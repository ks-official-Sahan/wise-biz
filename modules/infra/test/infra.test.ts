import { join } from "node:path";

import { createPool, findTablesWithoutRls, migrate } from "@wise-biz/db";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type pg from "pg";

const dir = join(import.meta.dirname, "..", "migrations");
let migrator: pg.Pool;
let worker: pg.Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [{ module: "infra", dir }]);
  migrator = createPool(db.url("migrator"));
  worker = createPool(db.url("worker"));
  drop = async () => {
    await migrator.end();
    await worker.end();
    await db.drop();
  };
});
afterAll(async () => {
  await drop();
});

interface PlanNode {
  "Node Type": string;
  "Index Name"?: string;
  Plans?: PlanNode[];
}
const flatten = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(flatten)];

describe("infra schema", () => {
  it("passes the RLS lint", async () => {
    expect(await findTablesWithoutRls(migrator, ["infra"])).toEqual([]);
  });

  it("wb_worker is not a superuser and does not bypass RLS", async () => {
    const r = await migrator.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "select rolsuper, rolbypassrls from pg_roles where rolname = 'wb_worker'",
    );
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("claim statement uses outbox_unpublished_idx with 300k published + 600 unpublished rows", async () => {
    const T = "0190a000-0000-7000-8000-000000000001";
    // One connection for the seed: tenant GUC and the timeout override must hold for the insert.
    const seed = await migrator.connect();
    try {
      await seed.query("select set_config('app.tenant_id', $1, false)", [T]);
      // Setup only: 300k rows can exceed the role's 15s statement_timeout under full-suite load.
      await seed.query("set statement_timeout = 0");
      await seed.query(
        `insert into infra.outbox (tenant_id,id,topic,key,type,version,payload,created_at,published_at)
         select $1, uuidv7(), 't','k','t',1,'{}', now() - make_interval(secs => 400000 - g),
                case when g <= 300000 then now() end
           from generate_series(1, 300600) g`,
        [T],
      );
      await seed.query("analyze infra.outbox");
      await seed.query("reset statement_timeout");
    } finally {
      seed.release();
    }
    const c = await worker.connect();
    try {
      await c.query("begin");
      const r = await c.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
        `explain (analyze, buffers, format json)
         update infra.outbox o
            set claimed_until = now() + make_interval(secs => 300), claimed_by = 'w', attempts = o.attempts + 1
           from (select tenant_id, id from infra.outbox
                  where published_at is null and quarantined_at is null and attempts < 10
                    and (claimed_until is null or claimed_until < now())
                  order by created_at, id limit 500 for update skip locked) c
          where o.tenant_id = c.tenant_id and o.id = c.id returning o.*`,
      );
      const plan = r.rows[0]?.["QUERY PLAN"][0]?.Plan;
      if (!plan) throw new Error("no plan");
      const nodes = flatten(plan);
      expect(nodes.some((n) => n["Index Name"] === "outbox_unpublished_idx")).toBe(true);
      expect(nodes.some((n) => n["Node Type"] === "Seq Scan")).toBe(false);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});
