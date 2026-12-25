import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import pg from "pg";

/**
 * Kafka soak sampler (docs/runbooks/kafka-soak.md). Two modes:
 *
 *   sample: every --interval seconds, read each consumer group's committed offsets and the partition end offsets,
 *           and append one CSV row per (group, topic, partition). lag_s is a lower bound on the age of the oldest
 *           unconsumed record, resolved at the probe points below (ListOffsets by timestamp).
 *   report: compute lag p95 per group from the CSV, and check that the outbox rows published in the window equal
 *           the events each consumer group consumed (infra.processed_events, as wb_worker). Exit 1 on a miss.
 *
 *   node scripts/kafka-lag-sampler.mts --out <csv> [--interval 10]
 *   node scripts/kafka-lag-sampler.mts --report <csv> --from <iso> --to <iso> [--grace 120] [--group-prefix ""]
 *
 * Env (secrets are never printed): KAFKA_BROKERS, KAFKA_TLS, KAFKA_SASL_MECHANISM, KAFKA_SASL_USERNAME,
 * KAFKA_SASL_PASSWORD (sample mode); DATABASE_WORKER_URL (report mode).
 * Plain Node. The Kafka client is the one packages/events already depends on (@platformatic/kafka), loaded from there
 * so this script adds no dependency.
 */

/** A lag at or above this, p95 per group, fails the soak. */
export const LAG_P95_LIMIT_S = 5;
/** Probe points for ListOffsets by timestamp. lag_s is the largest probe the oldest unconsumed record is older than. */
export const PROBES_S = [1, 2, 5, 10, 30, 60, 120, 300, 600] as const;

export type LagRow = Readonly<{
  ts: string;
  group: string;
  topic: string;
  partition: number;
  lagS: number;
  lagMessages: number;
}>;

export type Probe = Readonly<{ seconds: number; offsetAt: bigint }>;

/** Nearest-rank p95 (ceil(0.95 n)-th smallest). Undefined for no samples. */
export function p95(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1];
}

/**
 * Lower bound on the lag of one partition, in seconds. Records before `offsetAt(T)` are older than T. An unconsumed
 * record older than T exists iff committed < offsetAt(T). `offsetAt` is -1 when no record is that new: use end.
 */
export function lagSeconds(committed: bigint, end: bigint, probes: readonly Probe[]): number {
  if (committed >= end) return 0;
  let lag = 0;
  for (const p of probes) {
    const at = p.offsetAt < 0n ? end : p.offsetAt;
    if (committed < at && p.seconds > lag) lag = p.seconds;
  }
  return lag;
}

/** Per group: p95 and max of the worst-partition lag at each sample time. */
export function groupLag(
  rows: readonly LagRow[],
): Map<string, { p95: number; max: number; samples: number }> {
  const worst = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const byTs = worst.get(r.group) ?? new Map<string, number>();
    byTs.set(r.ts, Math.max(byTs.get(r.ts) ?? 0, r.lagS));
    worst.set(r.group, byTs);
  }
  const out = new Map<string, { p95: number; max: number; samples: number }>();
  for (const [group, byTs] of worst) {
    const series = [...byTs.values()];
    out.set(group, { p95: p95(series) ?? 0, max: Math.max(...series), samples: series.length });
  }
  return out;
}

export type Verdict = Readonly<{ ok: boolean; lines: string[] }>;

/**
 * Correctness and lag verdict. For each group, expected = outbox rows published in the window on the topics that
 * group read (from the CSV). consumed = processed_events rows of its consumer (group minus prefix). Equal, or fail.
 */
export function evaluate(
  input: Readonly<{
    rows: readonly LagRow[];
    publishedByTopic: ReadonlyMap<string, number>;
    consumedByConsumer: ReadonlyMap<string, number>;
    groupPrefix: string;
    limitS?: number;
  }>,
): Verdict {
  const limit = input.limitS ?? LAG_P95_LIMIT_S;
  const lines: string[] = [];
  let ok = true;
  if (input.rows.length === 0) return { ok: false, lines: ["no lag samples in the window"] };
  const topicsOf = new Map<string, Set<string>>();
  for (const r of input.rows) {
    const set = topicsOf.get(r.group) ?? new Set<string>();
    set.add(r.topic);
    topicsOf.set(r.group, set);
  }
  for (const [group, stat] of [...groupLag(input.rows)].sort(([a], [b]) => a.localeCompare(b))) {
    const lagOk = stat.p95 < limit;
    if (!lagOk) ok = false;
    lines.push(
      `${lagOk ? "PASS" : "FAIL"} lag ${group} p95=${stat.p95}s max=${stat.max}s samples=${stat.samples}`,
    );
    const consumer = group.startsWith(input.groupPrefix)
      ? group.slice(input.groupPrefix.length)
      : group;
    let expected = 0;
    for (const t of topicsOf.get(group) ?? []) expected += input.publishedByTopic.get(t) ?? 0;
    const consumed = input.consumedByConsumer.get(consumer) ?? 0;
    const countOk = expected === consumed;
    if (!countOk) ok = false;
    lines.push(
      `${countOk ? "PASS" : "FAIL"} count ${consumer} published=${expected} consumed=${consumed}`,
    );
  }
  return { ok, lines };
}

const CSV_HEADER = "ts,group,topic,partition,lag_s,lag_messages";

export function toCsvRow(r: LagRow): string {
  return [r.ts, r.group, r.topic, String(r.partition), String(r.lagS), String(r.lagMessages)].join(
    ",",
  );
}

export function parseCsv(text: string): LagRow[] {
  const rows: LagRow[] = [];
  for (const line of text.split("\n")) {
    if (line === "" || line === CSV_HEADER) continue;
    const [ts, group, topic, partition, lagS, lagMessages] = line.split(",");
    if (ts === undefined || group === undefined || topic === undefined) continue;
    rows.push({
      ts,
      group,
      topic,
      partition: Number(partition),
      lagS: Number(lagS),
      lagMessages: Number(lagMessages),
    });
  }
  return rows;
}

type KafkaAdmin = {
  listGroups(): Promise<Map<string, unknown>>;
  listConsumerGroupOffsets(o: { groups: string[] }): Promise<
    {
      groupId: string;
      topics: { name: string; partitions: { partitionIndex: number; committedOffset: bigint }[] }[];
    }[]
  >;
  listOffsets(o: {
    topics: { name: string; partitions: { partitionIndex: number; timestamp: bigint }[] }[];
  }): Promise<{ name: string; partitions: { partitionIndex: number; offset: bigint }[] }[]>;
  close(): Promise<void>;
};

async function openAdmin(env: NodeJS.ProcessEnv): Promise<KafkaAdmin> {
  const brokers = (env["KAFKA_BROKERS"] ?? "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);
  if (brokers.length === 0) throw new Error("KAFKA_BROKERS is required");
  const req = createRequire(new URL("../packages/events/package.json", import.meta.url));
  const mod = (await import(pathToFileURL(req.resolve("@platformatic/kafka")).href)) as {
    Admin: new (o: unknown) => KafkaAdmin;
  };
  const sasl =
    env["KAFKA_SASL_MECHANISM"] !== undefined && env["KAFKA_SASL_USERNAME"] !== undefined
      ? {
          mechanism: env["KAFKA_SASL_MECHANISM"].toUpperCase(),
          username: env["KAFKA_SASL_USERNAME"],
          password: env["KAFKA_SASL_PASSWORD"] ?? "",
        }
      : undefined;
  return new mod.Admin({
    clientId: "wb-lag-sampler",
    bootstrapBrokers: brokers,
    ...(env["KAFKA_TLS"] === "true" && { tls: {} }),
    ...(sasl !== undefined && { sasl }),
  });
}

/** One sampling pass: returns the CSV rows for every group and partition it can see. */
export async function sampleOnce(admin: KafkaAdmin, now: number): Promise<LagRow[]> {
  const groups = [...(await admin.listGroups()).keys()];
  if (groups.length === 0) return [];
  const committed = await admin.listConsumerGroupOffsets({ groups });
  const parts = new Map<string, Set<number>>();
  for (const g of committed)
    for (const t of g.topics) {
      if (t.name.endsWith(".dlq")) continue;
      const set = parts.get(t.name) ?? new Set<number>();
      for (const p of t.partitions) set.add(p.partitionIndex);
      parts.set(t.name, set);
    }
  const topicsFor = (timestampOf: (ms: number) => bigint) =>
    [...parts].map(([name, set]) => ({
      name,
      partitions: [...set].map((partitionIndex) => ({
        partitionIndex,
        timestamp: timestampOf(now),
      })),
    }));
  const latest = await admin.listOffsets({ topics: topicsFor(() => -1n) });
  const end = new Map<string, bigint>();
  for (const t of latest)
    for (const p of t.partitions) end.set(`${t.name}/${p.partitionIndex}`, p.offset);
  const probesByKey = new Map<string, Probe[]>();
  for (const s of PROBES_S) {
    const at = await admin.listOffsets({ topics: topicsFor(() => BigInt(now - s * 1000)) });
    for (const t of at)
      for (const p of t.partitions) {
        const key = `${t.name}/${p.partitionIndex}`;
        probesByKey.set(key, [...(probesByKey.get(key) ?? []), { seconds: s, offsetAt: p.offset }]);
      }
  }
  const ts = new Date(now).toISOString();
  const rows: LagRow[] = [];
  for (const g of committed) {
    for (const t of g.topics) {
      if (t.name.endsWith(".dlq")) continue;
      for (const p of t.partitions) {
        const key = `${t.name}/${p.partitionIndex}`;
        const e = end.get(key) ?? p.committedOffset;
        const c = p.committedOffset;
        rows.push({
          ts,
          group: g.groupId,
          topic: t.name,
          partition: p.partitionIndex,
          lagS: lagSeconds(c, e, probesByKey.get(key) ?? []),
          lagMessages: Number(e > c ? e - c : 0n),
        });
      }
    }
  }
  return rows;
}

async function sampleLoop(out: string, intervalS: number): Promise<void> {
  const admin = await openAdmin(process.env);
  if (!existsSync(out) || statSync(out).size === 0) appendFileSync(out, `${CSV_HEADER}\n`);
  let stopping = false;
  const stop = (): void => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    while (!stopping) {
      const started = Date.now();
      try {
        const rows = await sampleOnce(admin, started);
        if (rows.length > 0) appendFileSync(out, `${rows.map(toCsvRow).join("\n")}\n`);
        console.log(`${new Date(started).toISOString()} rows=${String(rows.length)}`);
      } catch (err) {
        console.error(`sample failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await new Promise((r) =>
        setTimeout(r, Math.max(0, intervalS * 1000 - (Date.now() - started))),
      );
    }
  } finally {
    await admin.close();
  }
}

async function report(
  csv: string,
  from: string,
  to: string,
  graceS: number,
  groupPrefix: string,
): Promise<number> {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs)
    throw new Error("--from/--to must be ISO times, to > from");
  const rows = parseCsv(readFileSync(csv, "utf8")).filter((r) => {
    const t = Date.parse(r.ts);
    return t >= fromMs && t < toMs;
  });
  const url = process.env["DATABASE_WORKER_URL"];
  if (url === undefined) throw new Error("DATABASE_WORKER_URL is required (wb_worker)");
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    // Cross-tenant by design (worker role, RLS worker_select). Counts are grouped by tenant_id so every row stays scoped.
    const published = await pool.query<{ topic: string; n: string }>(
      `select topic, count(*)::text n from infra.outbox
        where published_at >= $1 and published_at < $2 and quarantined_at is null
        group by tenant_id, topic`,
      [new Date(fromMs), new Date(toMs)],
    );
    const consumed = await pool.query<{ consumer: string; n: string }>(
      `select p.consumer, count(*)::text n from infra.processed_events p
        where p.processed_at >= $1 and p.processed_at < $2
        group by p.tenant_id, p.consumer`,
      [new Date(fromMs), new Date(toMs + graceS * 1000)],
    );
    const pub = new Map<string, number>();
    for (const r of published.rows) pub.set(r.topic, (pub.get(r.topic) ?? 0) + Number(r.n));
    const con = new Map<string, number>();
    for (const r of consumed.rows) con.set(r.consumer, (con.get(r.consumer) ?? 0) + Number(r.n));
    const verdict = evaluate({ rows, publishedByTopic: pub, consumedByConsumer: con, groupPrefix });
    console.log(verdict.lines.join("\n"));
    console.log(verdict.ok ? "SOAK PASS" : "SOAK FAIL");
    return verdict.ok ? 0 : 1;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      interval: { type: "string", default: "10" },
      report: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      grace: { type: "string", default: "120" },
      "group-prefix": { type: "string", default: "" },
    },
    strict: true,
  });
  if (values.report !== undefined) {
    if (values.from === undefined || values.to === undefined)
      throw new Error("--report needs --from and --to");
    return report(
      values.report,
      values.from,
      values.to,
      Number(values.grace),
      values["group-prefix"] ?? "",
    );
  }
  if (values.out === undefined) throw new Error("pass --out <csv> to sample, or --report <csv>");
  await sampleLoop(values.out, Number(values.interval));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    },
  );
}
