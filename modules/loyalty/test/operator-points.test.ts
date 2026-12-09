import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createLoyaltyConsumer } from "../src/consumer.ts";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");

let db: TestDatabase;
let worker: pg.Pool;
let admin: pg.Pool;
let app: pg.Pool;
const consumer = createLoyaltyConsumer();

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "loyalty", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  worker = createPool(db.url("worker"), { max: 4 });
  admin = createPool(db.url("admin"));
  app = createPool(db.url("app"), { max: 2 });
});
afterAll(async () => {
  await Promise.all([worker.end(), admin.end(), app.end()]);
  await db.drop();
});

async function tenant(operator: boolean, over = ""): Promise<string> {
  const t = uuidv7();
  await admin.query(
    `insert into loyalty.settings (tenant_id, enabled, currency, earn_minor_per_point, point_value_minor,
       operator_points_enabled, operator_minor_per_point, upsell_line_threshold, upsell_bonus_points)
     values ($1, true, 'LKR', 1, 1, $2, 100, 3, 5)`,
    [t, operator],
  );
  if (over !== "")
    await admin.query(`update loyalty.settings set ${over} where tenant_id = $1`, [t]);
  return t;
}

const envelope = (tenantId: string, type: string, data: unknown) => ({
  id: uuidv7(),
  type,
  version: 1,
  tenantId,
  time: "2026-03-10T10:00:00.000Z",
  data,
});
const OP = uuidv7();
const BR = uuidv7();
function sale(
  t: string,
  o: { lines?: number[]; tax?: number; op?: string; saleId?: string; businessDate?: string } = {},
) {
  const saleId = o.saleId ?? uuidv7();
  return {
    saleId,
    e: envelope(t, "sales.sale.completed", {
      saleId,
      customerId: null,
      currency: "LKR",
      completedAt: "2026-03-10T09:59:00.000Z",
      ...(o.businessDate === undefined ? {} : { businessDate: o.businessDate }),
      promotionIds: [],
      operatorId: o.op ?? OP,
      branchId: BR,
      lines: (o.lines ?? [1000]).map((totalMinor, line) => ({
        line,
        totalMinor,
        taxMinor: o.tax ?? 0,
      })),
      tenders: [{ kind: "cash", amountMinor: 1000 }],
    }),
  };
}
const voided = (t: string, saleId: string, occurredAt = "2026-03-11T11:00:00.000Z") =>
  envelope(t, "sales.sale.voided", {
    saleId,
    voidId: uuidv7(),
    operatorId: uuidv7(),
    occurredAt,
  });
async function deliver(t: string, e: ReturnType<typeof envelope>) {
  await withTenantTx(worker, { tenantId: t, requestId: "test" }, (tx) =>
    consumer.handle({ type: e.type, payload: e }, { client: tx as unknown as pg.PoolClient }),
  );
}
const rows = async (t: string) =>
  (
    await admin.query<{
      kind: string;
      points: number;
      operator_id: string;
      branch_id: string;
      net_minor: string;
      line_count: number;
      month: string;
    }>(
      `select kind, points, operator_id, branch_id, net_minor::text, line_count, month::text
         from loyalty.operator_activity where tenant_id = $1 order by occurred_at, kind`,
      [t],
    )
  ).rows;

describe("operator points consumer", () => {
  it("disabled tenant (or no settings row): no rows", async () => {
    const off = await tenant(false);
    await deliver(off, sale(off).e);
    expect(await rows(off)).toEqual([]);
    const none = uuidv7();
    await deliver(none, sale(none).e);
    expect(await rows(none)).toEqual([]);
  });

  it("enabled: floor(net / minorPerPoint), net of tax, UTC month, operator and branch recorded", async () => {
    const t = await tenant(true);
    await deliver(t, sale(t, { lines: [550, 500], tax: 25 }).e); // net 1000 -> 10, 2 lines < 3
    expect(await rows(t)).toEqual([
      {
        kind: "sale",
        points: 10,
        operator_id: OP,
        branch_id: BR,
        net_minor: "1000",
        line_count: 2,
        month: "2026-03-01",
      },
    ]);
  });

  it("upsell bonus at or above the line threshold", async () => {
    const t = await tenant(true);
    await deliver(t, sale(t, { lines: [100, 100, 100] }).e); // 3 + 5
    expect((await rows(t))[0]?.points).toBe(8);
  });

  it("a sale event without operator or branch records nothing", async () => {
    const t = await tenant(true);
    const s = sale(t);
    const d = s.e.data as Record<string, unknown>;
    delete d.operatorId;
    await deliver(t, s.e);
    expect(await rows(t)).toEqual([]);
  });

  it("a void adds a 0-point row for the original operator and never subtracts", async () => {
    const t = await tenant(true);
    const s = sale(t, { lines: [1000] });
    await deliver(t, s.e);
    await deliver(t, voided(t, s.saleId));
    const r = await rows(t);
    expect(r.map((x) => [x.kind, x.points, x.operator_id, x.branch_id])).toEqual([
      ["sale", 10, OP, BR],
      ["void", 0, OP, BR],
    ]);
  });

  it("buckets by the sale's branch-local businessDate, not the UTC instant", async () => {
    const t = await tenant(true);
    await deliver(t, sale(t, { businessDate: "2026-02-28" }).e); // completedAt is March in UTC
    expect((await rows(t))[0]?.month).toBe("2026-02-01");
  });

  it("a void counts in its sale's month, even when voided the next month", async () => {
    const t = await tenant(true);
    const s = sale(t);
    await deliver(t, s.e);
    await deliver(t, voided(t, s.saleId, "2026-04-02T08:00:00.000Z"));
    expect((await rows(t)).map((x) => [x.kind, x.month])).toEqual([
      ["sale", "2026-03-01"],
      ["void", "2026-03-01"],
    ]);
  });

  it("a sale recorded while on keeps its void after operator points are switched off", async () => {
    const t = await tenant(true);
    const s = sale(t);
    await deliver(t, s.e);
    await admin.query(
      `update loyalty.settings set operator_points_enabled = false where tenant_id = $1`,
      [t],
    );
    await deliver(t, voided(t, s.saleId));
    expect((await rows(t)).map((x) => x.kind)).toEqual(["sale", "void"]);
  });

  it("loyalty program off: no rows even with operator points on", async () => {
    const t = await tenant(true, "enabled = false");
    await deliver(t, sale(t).e);
    expect(await rows(t)).toEqual([]);
  });

  it("an oversized sale is clamped to int4 and does not stall the consumer", async () => {
    const t = await tenant(true, "operator_minor_per_point = 1");
    await deliver(t, sale(t, { lines: [Number.MAX_SAFE_INTEGER] }).e);
    expect((await rows(t))[0]?.points).toBe(2_147_483_647);
  });

  it("a void for an unknown sale records nothing", async () => {
    const t = await tenant(true);
    await deliver(t, voided(t, uuidv7()));
    expect(await rows(t)).toEqual([]);
  });

  it("redelivery is idempotent", async () => {
    const t = await tenant(true);
    const s = sale(t);
    const v = voided(t, s.saleId);
    for (let i = 0; i < 2; i++) {
      await deliver(t, s.e);
      await deliver(t, v);
    }
    expect(await rows(t)).toHaveLength(2);
  });

  it("tenants are isolated: same sale id in two tenants, the app role sees only its own", async () => {
    const a = await tenant(true);
    const b = await tenant(true);
    const saleId = uuidv7();
    await deliver(a, sale(a, { saleId }).e);
    await deliver(b, sale(b, { saleId }).e);
    expect(await rows(a)).toHaveLength(1);
    expect(await rows(b)).toHaveLength(1);
    const seen = await withTenantTx(app, { tenantId: a, requestId: "t" }, (tx) =>
      tx.query("select 1 from loyalty.operator_activity"),
    );
    expect(seen.rowCount).toBe(1);
  });

  it("is insert-only for the worker and read-only for the app", async () => {
    const t = await tenant(true);
    await deliver(t, sale(t).e);
    const run = (pool: pg.Pool, sql: string) =>
      withTenantTx(pool, { tenantId: t, requestId: "g" }, (tx) => tx.query(sql)).then(
        () => null,
        (e: unknown) => (e as Error).message,
      );
    expect(await run(worker, "update loyalty.operator_activity set points = 99")).toMatch(
      /permission denied/,
    );
    expect(await run(worker, "delete from loyalty.operator_activity")).toMatch(/permission denied/);
    expect(await run(app, "delete from loyalty.operator_activity")).toMatch(/permission denied/);
    expect(await run(app, "insert into loyalty.operator_activity default values")).toMatch(
      /permission denied/,
    );
  });
});
