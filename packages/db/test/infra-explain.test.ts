import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appendOutbox, withTenantTx } from "../src/index.ts";
import { CLAIM_OUTBOX_SQL, OLDEST_UNPUBLISHED_SQL } from "../src/infra/relay.ts";

import { uuid7 } from "./helpers.ts";
import { ctx, event, infraSetup } from "./infra-helpers.ts";

import type pg from "pg";

interface PlanNode {
  "Node Type": string;
  "Index Name"?: string;
  Alias?: string;
  "Subplan Name"?: string;
  Plans?: PlanNode[];
}

const flatten = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(flatten)];

/** Plan with seq scans priced out, so an index only shows up when the planner can use it. */
async function planOf(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<PlanNode[]> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local enable_seqscan = off");
    const res = await client.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
      `explain (format json) ${sql}`,
      params,
    );
    await client.query("rollback");
    const plan = res.rows[0]?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("EXPLAIN returned no plan");
    return flatten(plan);
  } finally {
    client.release();
  }
}

let app: pg.Pool;
let worker: pg.Pool;
let migrator: pg.Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ app, worker, migrator, drop } = await infraSetup());
});
afterAll(async () => {
  await drop();
});

describe("EXPLAIN: outbox relay queries", () => {
  it("the per-key blocker probe (alias p) is served by outbox_key_unpublished_idx", async () => {
    const tenant = uuid7();
    await withTenantTx(app, ctx(tenant), (tx) =>
      appendOutbox(
        tx,
        Array.from({ length: 300 }, () => event({ key: uuid7() })),
      ),
    );
    await migrator.query("analyze infra.outbox"); // ANALYZE is owner-only; the worker pool would skip it
    // Same statement claimOutboxBatch runs; EXPLAIN without ANALYZE executes nothing, so no claims are taken.
    // Params: leaseMs, workerId, maxAttempts, limit.
    const plan = await planOf(worker, CLAIM_OUTBOX_SQL, [300_000, "explain", 10, 50]);
    const probe = plan.find((n) => n.Alias === "p");
    expect(probe?.["Index Name"]).toBe("outbox_key_unpublished_idx");
    // Materialized once per claim: inlined, the probe re-ran per candidate (700 rows: 490,000 probes, 62 s).
    expect(plan.some((n) => n["Subplan Name"] === "CTE blocker")).toBe(true);
  });

  it("the relay lag probe is served by outbox_unpublished_idx", async () => {
    const plan = await planOf(worker, OLDEST_UNPUBLISHED_SQL);
    expect(plan.some((n) => n["Index Name"] === "outbox_unpublished_idx")).toBe(true);
  });
});
