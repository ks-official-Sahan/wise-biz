import { metrics as otel } from "@opentelemetry/api";
import { metrics as sdkMetrics } from "@opentelemetry/sdk-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMetrics } from "../src/metrics.ts";

interface Line {
  obj: Record<string, unknown>;
  msg: string | undefined;
}

type Over = Partial<{
  age: () => Promise<number | null>;
  horizon: () => Promise<number>;
  relay: () => Promise<number | null>;
  dead: () => Promise<{ consumer: string; count: number }[]>;
}>;

function harness(over: Over = {}) {
  const lines: Line[] = [];
  const errors: Line[] = [];
  const logger = {
    info: (obj: object, msg?: string) => lines.push({ obj: obj as Record<string, unknown>, msg }),
    warn: (obj: object, msg?: string) => errors.push({ obj: obj as Record<string, unknown>, msg }),
    error: (obj: object, msg?: string) => errors.push({ obj: obj as Record<string, unknown>, msg }),
  };
  const metrics = createMetrics({
    logger,
    oldestUnchainedAgeMs: over.age ?? (() => Promise.resolve(1500)),
    partitionHorizonMonths: over.horizon ?? (() => Promise.resolve(3)),
    relayLagMs: over.relay ?? (() => Promise.resolve(null)),
    deadLettersOpen: over.dead ?? (() => Promise.resolve([])),
  });
  return { metrics, lines, errors };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("worker metrics", () => {
  it("counts, drops tenant labels, probes gauges, emits every 60 s and on stop", async () => {
    const { metrics, lines } = harness({ relay: () => Promise.resolve(25) });
    metrics.onAuditMetric("audit_chain_rows", 5, { tenantId: "t1" });
    metrics.onAuditMetric("audit_chain_rows", 2, { tenantId: "t2" });
    metrics.onAuditMetric("audit_job_error", 1, { job: "audit-anchor" });
    metrics.onMetric("relay_batch", 10, {});
    metrics.start();
    await vi.advanceTimersByTimeAsync(60_000);
    const first = lines.find((l) => l.msg === "metrics");
    expect(first?.obj).toMatchObject({
      counters: { audit_chain_rows: 7, "audit_job_error{job=audit-anchor}": 1, relay_batch: 10 },
      gauges: {
        relay_lag_ms: 25,
        audit_oldest_unchained_age_ms: 1500,
        audit_partition_horizon_months: 3,
      },
    });
    const before = lines.length;
    await metrics.stop();
    expect(lines.length).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(lines.length).toBe(before + 1);
  });

  it("dead-letter gauge is one series per consumer and drops consumers whose open count hit zero", async () => {
    let rows = [
      { consumer: "a.b", count: 3 },
      { consumer: "c.d", count: 1 },
    ];
    const { metrics } = harness({ dead: () => Promise.resolve(rows) });
    metrics.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(metrics.snapshot().gauges).toMatchObject({
      "dead_letters_open{consumer=a.b}": 3,
      "dead_letters_open{consumer=c.d}": 1,
    });
    rows = [{ consumer: "a.b", count: 2 }];
    await vi.advanceTimersByTimeAsync(30_000);
    const dead = Object.keys(metrics.snapshot().gauges).filter((k) =>
      k.startsWith("dead_letters_open"),
    );
    expect(dead).toEqual(["dead_letters_open{consumer=a.b}"]);
    await metrics.stop();
  });

  it("relay lag rises while the probe keeps failing to see a publish (broker down)", async () => {
    let lag = 1_000;
    const { metrics } = harness({ relay: () => Promise.resolve(lag) });
    metrics.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(metrics.snapshot().gauges.relay_lag_ms).toBe(1_000);
    lag = 61_000; // broker down for a minute: no publish happened, the oldest row only got older
    await vi.advanceTimersByTimeAsync(30_000);
    expect(metrics.snapshot().gauges.relay_lag_ms).toBe(61_000);
    await metrics.stop();
  });

  it("logs ERROR when the partition horizon is below 2 months", async () => {
    const { metrics, errors } = harness({ horizon: () => Promise.resolve(1) });
    metrics.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(errors.some((e) => e.msg?.toLowerCase().includes("partition horizon"))).toBe(true);
    await metrics.stop();
  });

  it("a failing probe keeps the old gauge and never throws; null age means 0", async () => {
    let n = 0;
    const { metrics, lines, errors } = harness({
      age: () => (n++ === 0 ? Promise.resolve(null) : Promise.reject(new Error("db down"))),
    });
    metrics.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(metrics.snapshot().gauges.audit_oldest_unchained_age_ms).toBe(0);
    expect(errors.length).toBe(1);
    await metrics.stop();
    expect(lines.at(-1)?.msg).toBe("metrics");
  });
});

describe("worker metrics export (OpenTelemetry)", () => {
  it("exports histograms and gauges with consumer-only labels (no tenant or event id)", async () => {
    vi.useRealTimers(); // the SDK reader's flush uses real timers
    const exporter = new sdkMetrics.InMemoryMetricExporter(
      sdkMetrics.AggregationTemporality.CUMULATIVE,
    );
    const reader = new sdkMetrics.PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: 3_600_000,
    });
    const provider = new sdkMetrics.MeterProvider({ readers: [reader] });
    otel.setGlobalMeterProvider(provider);
    const { metrics } = harness({
      relay: () => Promise.resolve(42_000),
      dead: () => Promise.resolve([{ consumer: "loyalty.points", count: 2 }]),
    });
    metrics.onMetric("handle_ms", 250, {
      consumer: "loyalty.points",
      tenantId: "t-secret",
      eventId: "e-1",
    });
    metrics.onMetric("consumer_lag_ms", 7_000, { consumer: "loyalty.points" });
    metrics.onMetric("produce_ms", 12, {});
    metrics.start();
    await new Promise((r) => setTimeout(r, 50)); // let the immediate probe settle
    await provider.forceFlush();
    const all = exporter.getMetrics().flatMap((rm) => rm.scopeMetrics.flatMap((s) => s.metrics));
    const byName = Object.fromEntries(all.map((m) => [m.descriptor.name, m]));
    expect(Object.keys(byName)).toEqual(
      expect.arrayContaining([
        "wb.consumer.handle.duration",
        "wb.consumer.lag",
        "wb.kafka.produce.duration",
        "wb.relay.lag",
        "wb.dead_letters.open",
      ]),
    );
    const handle = byName["wb.consumer.handle.duration"];
    const attrs = handle?.dataPoints.map((d) => d.attributes) ?? [];
    expect(attrs).toEqual([{ consumer: "loyalty.points" }]);
    // Second-based buckets (advice), not the SDK millisecond defaults: 5 s is a boundary for the lag alert.
    const value = handle?.dataPoints[0]?.value;
    const bounds = typeof value === "object" && "buckets" in value ? value.buckets.boundaries : [];
    expect(bounds).toContain(5);
    expect(bounds[0]).toBeLessThan(0.1);
    expect(JSON.stringify(all)).not.toContain("t-secret");
    expect(JSON.stringify(all)).not.toContain("e-1");
    await metrics.stop();
    await provider.shutdown();
    otel.disable();
  });
});
