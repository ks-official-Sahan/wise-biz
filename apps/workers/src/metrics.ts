import { metrics as otel } from "@opentelemetry/api";

import type { Histogram } from "@opentelemetry/api";
import type { BusLogger, OnMetric } from "@wise-biz/events";
import type { AuditOnMetric } from "@wise-biz/module-audit";

const EMIT_MS = 60_000;
const PROBE_MS = 30_000;
/** Below this many future monthly audit partitions, inserts will start failing soon: page. */
const MIN_PARTITION_HORIZON_MONTHS = 2;
/** The only label keys that survive into keys and OTel attributes. Tenant ids and event ids are never metric labels. */
const LABEL_KEYS = ["job", "op", "consumer"] as const;

/** Gauges are "last value wins" series keyed by name + labels; histograms feed OTel only; the rest are counters. */
const GAUGE_METRICS = new Set([
  "relay_lag_ms",
  "audit_oldest_unchained_age_ms",
  "audit_partition_horizon_months",
  "dead_letters_open",
]);
/** Histogram name -> OTel instrument (seconds, the OTel and Prometheus convention). */
const HISTOGRAMS: Readonly<Record<string, string>> = {
  produce_ms: "wb.kafka.produce.duration",
  handle_ms: "wb.consumer.handle.duration",
  consumer_lag_ms: "wb.consumer.lag",
};
/** Seconds. Dense below the 5 s lag alert threshold so p95 is resolvable there. */
const BUCKETS_S = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
/** Gauge name -> OTel observable gauge (seconds for lag; a count for dead letters). */
const OTEL_GAUGES: Readonly<Record<string, { name: string; unit: string; scale: number }>> = {
  relay_lag_ms: { name: "wb.relay.lag", unit: "s", scale: 1000 },
  dead_letters_open: { name: "wb.dead_letters.open", unit: "{dead_letter}", scale: 1 },
};
/** OTel instrument name and unit for each exported series (read by the alert-rule test). */
export const OTEL_INSTRUMENTS: readonly { name: string; unit: string }[] = [
  ...Object.values(HISTOGRAMS).map((name) => ({ name, unit: "s" })),
  ...Object.values(OTEL_GAUGES).map((g) => ({ name: g.name, unit: g.unit })),
];

export interface MetricsSnapshot {
  counters: Record<string, number>;
  gauges: Record<string, number>;
}

export interface WorkerMetrics {
  onMetric: OnMetric;
  onAuditMetric: AuditOnMetric;
  snapshot(): MetricsSnapshot;
  /** Start the 60 s log emitter and the 30 s gauge probes (probe once immediately). */
  start(): void;
  /** Stop timers and emit one final line. Never throws. */
  stop(): Promise<void>;
}

export type MetricsOptions = Readonly<{
  logger: BusLogger;
  /** Age in ms of the oldest unchained audit row, or null when none. Run as wb_chainer. DB-free for tests. */
  oldestUnchainedAgeMs: () => Promise<number | null>;
  /** Months of audit partitions that exist ahead of now (auditPartitionHorizon). */
  partitionHorizonMonths: () => Promise<number>;
  /** Age in ms of the oldest unpublished, non-quarantined outbox row, or null. Run as wb_worker. */
  relayLagMs: () => Promise<number | null>;
  /** Open dead letters per consumer (consumers with none are absent). Run as wb_worker. */
  deadLettersOpen: () => Promise<{ consumer: string; count: number }[]>;
}>;

/** SQL for `oldestUnchainedAgeMs` (uses the partial work-queue index on hash IS NULL). */
export const OLDEST_UNCHAINED_SQL =
  "select extract(epoch from now() - min(at)) * 1000 as age_ms from audit.audit_log where hash is null";

/** SQL for `deadLettersOpen`. Index: dead_letters_status_idx (status leads). */
export const DEAD_LETTERS_OPEN_SQL =
  "select consumer, count(*)::int as count from infra.dead_letters where status = 'open' group by consumer";

type Series = Readonly<{ name: string; labels: Readonly<Record<string, string>>; value: number }>;

/** Only allow-listed label keys, so cardinality stays bounded by consumer and job names. */
function pick(labels: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    LABEL_KEYS.flatMap((k) => (labels[k] === undefined ? [] : [[k, labels[k]]])),
  );
}

function keyOf(name: string, labels: Readonly<Record<string, string>>): string {
  const parts = Object.entries(pick(labels)).map(([k, v]) => `${k}=${v}`);
  return parts.length === 0 ? name : `${name}{${parts.join(",")}}`;
}

/**
 * In-process metrics sink. Counters and gauges live in Maps and are flushed as ONE structured log line
 * (`{"msg":"metrics","counters":{...},"gauges":{...}}`) every 60 s and on shutdown; counters are cumulative since process
 * start. The same hook also feeds OpenTelemetry instruments (histograms for produce, handle and consumer lag; observable
 * gauges for relay lag and open dead letters), exported by the OTel SDK when OTLP is configured.
 */
export function createMetrics(opts: MetricsOptions): WorkerMetrics {
  const { logger } = opts;
  const counters = new Map<string, number>();
  const gauges = new Map<string, Series>();
  const histograms = new Map<string, Histogram>();
  let timers: NodeJS.Timeout[] = [];

  const meter = otel.getMeter("wise-biz-workers");
  for (const [name, otelName] of Object.entries(HISTOGRAMS)) {
    histograms.set(
      name,
      meter.createHistogram(otelName, {
        unit: "s",
        advice: { explicitBucketBoundaries: BUCKETS_S },
      }),
    );
  }
  for (const [name, g] of Object.entries(OTEL_GAUGES)) {
    const obs = meter.createObservableGauge(g.name, { unit: g.unit });
    obs.addCallback((r) => {
      for (const s of gauges.values())
        if (s.name === name) r.observe(s.value / g.scale, pick(s.labels));
    });
  }

  const setGauge = (
    name: string,
    value: number,
    labels: Readonly<Record<string, string>> = {},
  ): void => {
    gauges.set(keyOf(name, labels), { name, labels, value });
  };

  const record = (name: string, value: number, labels: Readonly<Record<string, string>>): void => {
    const h = histograms.get(name);
    if (h) {
      h.record(value / 1000, pick(labels));
    } else if (GAUGE_METRICS.has(name)) {
      setGauge(name, value, labels);
    } else {
      const k = keyOf(name, labels);
      counters.set(k, (counters.get(k) ?? 0) + value);
    }
  };

  const snapshot = (): MetricsSnapshot => ({
    counters: Object.fromEntries(counters),
    gauges: Object.fromEntries([...gauges].map(([k, s]) => [k, s.value])),
  });

  const emit = (): void => {
    try {
      logger.info(snapshot(), "metrics");
    } catch {
      // logging must not break shutdown
    }
  };

  const probe = async (): Promise<void> => {
    try {
      const age = await opts.oldestUnchainedAgeMs();
      setGauge("audit_oldest_unchained_age_ms", Math.max(0, Math.round(age ?? 0)));
    } catch (e) {
      logger.warn({ err: e }, "metrics: oldest-unchained probe failed");
    }
    try {
      const months = await opts.partitionHorizonMonths();
      setGauge("audit_partition_horizon_months", months);
      if (months < MIN_PARTITION_HORIZON_MONTHS) {
        logger.error(
          { months },
          "AUDIT PARTITION HORIZON below 2 months: partition job is not keeping up",
        );
      }
    } catch (e) {
      logger.warn({ err: e }, "metrics: partition horizon probe failed");
    }
    try {
      setGauge("relay_lag_ms", Math.max(0, Math.round((await opts.relayLagMs()) ?? 0)));
    } catch (e) {
      logger.warn({ err: e }, "metrics: relay lag probe failed");
    }
    try {
      const rows = await opts.deadLettersOpen();
      // Reset the family first so a consumer whose open count fell to zero stops reporting a stale value.
      for (const k of [...gauges.keys()]) if (k.startsWith("dead_letters_open")) gauges.delete(k);
      for (const r of rows) setGauge("dead_letters_open", r.count, { consumer: r.consumer });
    } catch (e) {
      logger.warn({ err: e }, "metrics: dead-letter probe failed");
    }
  };

  return {
    onMetric: record,
    onAuditMetric: record,
    snapshot,
    start() {
      if (timers.length > 0) return;
      void probe();
      timers = [setInterval(emit, EMIT_MS), setInterval(() => void probe(), PROBE_MS)];
      for (const t of timers) t.unref();
    },
    stop() {
      for (const t of timers) clearInterval(t);
      timers = [];
      emit();
      return Promise.resolve();
    },
  };
}
