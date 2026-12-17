/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { openEntitlements, policyMiddleware } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createLoyaltyConsumer } from "../src/consumer.ts";
import { lockCustomers } from "../src/ctx.ts";
import { createLoyaltyModule, post, runExpirySweep } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
const USER = uuidv7();

const loyalty = createLoyaltyModule();
const catalog = createCatalog(loyalty.permissions);
const matrix = matrixFromRows(catalog, [
  { role: "cashier", permission: "loyalty:redeem" as const },
  { role: "reader", permission: "loyalty:read" as const },
  { role: "manager", permission: "loyalty:read" as const },
  { role: "manager", permission: "loyalty:adjust" as const },
]);
const consumer = createLoyaltyConsumer();

let db: TestDatabase;
let pool: pg.Pool;
let worker: pg.Pool;
let admin: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "loyalty", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  pool = createPool(db.url("app"), { max: 8 });
  worker = createPool(db.url("worker"), { max: 4 });
  admin = createPool(db.url("admin"));
});
afterAll(async () => {
  await Promise.all([pool.end(), worker.end(), admin.end()]);
  await db.drop();
});

async function tenant(earnMinorPerPoint = 1_000_000): Promise<string> {
  const t = uuidv7();
  await admin.query(
    `insert into loyalty.settings (tenant_id, enabled, currency, earn_minor_per_point, point_value_minor, offline_cap_bps, pending_ttl_minutes)
     values ($1, true, 'LKR', $2, 1, 10000, 60)`,
    [t, earnMinorPerPoint],
  );
  return t;
}

const credit = (t: string, customerId: string, points: number) =>
  withTenantTx(worker, { tenantId: t, requestId: "seed" }, (tx) =>
    post(tx, t, [
      {
        id: uuidv7(),
        customerId,
        kind: "earn",
        points,
        sourceType: "seed",
        sourceId: uuidv7(),
        occurredAt: new Date("2025-01-01T00:00:00Z"),
      },
    ]),
  );

function appFor(tenantId: string, role: string) {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (res) => {
      if (!res.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-loyalty-merge");
    c.set("auth", {
      kind: "user",
      userId: USER,
      sessionId: "01900000-0000-7000-8000-0000000000aa",
      tenantId,
      roles: [role],
      branchScope: "all",
      permissionsVersion: 1,
    });
    c.set("logger", { info: () => undefined } as never);
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  loyalty.routes(app, {
    pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: openEntitlements,
  });
  app.onError((err, c) => {
    const problem = toProblem(err, "req-loyalty-merge");
    return c.json(problem, problem.status as 404);
  });
  return app;
}

async function call(t: string, role: string, method: string, path: string, body?: unknown) {
  const res = await appFor(t, role).request(`/v1/loyalty${path}`, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}
const redeem = (t: string, customerId: string, points: number, saleId = uuidv7()) =>
  call(t, "cashier", "POST", "/redemptions", { id: uuidv7(), customerId, saleId, points });
const queue = async (t: string) =>
  (await call(t, "manager", "GET", "/redemptions?flagged=true")).body.items as any[];

const envelope = (tenantId: string, type: string, data: unknown) => ({
  id: uuidv7(),
  type,
  version: 1,
  tenantId,
  time: "2026-03-01T10:00:00.000Z",
  data,
});
function saleEvent(
  t: string,
  o: {
    saleId?: string;
    customerId: string | null;
    tender?: number;
    line?: number;
    at?: string;
  },
) {
  return envelope(t, "sales.sale.completed", {
    saleId: o.saleId ?? uuidv7(),
    customerId: o.customerId,
    currency: "LKR",
    completedAt: o.at ?? "2026-03-01T09:59:00.000Z",
    lines: [{ line: 0, totalMinor: o.line ?? 1000, taxMinor: 0, discountMinor: 0 }],
    tenders:
      o.tender === undefined
        ? [{ kind: "cash", amountMinor: 1000 }]
        : [{ kind: "loyalty", amountMinor: o.tender }],
  });
}
const mergeEvent = (t: string, source: string, into: string) =>
  envelope(t, "customers.customer.merged", {
    customerId: source,
    intoId: into,
    mergedAt: "2026-03-01T10:00:00.000Z",
  });

async function deliver(t: string, e: ReturnType<typeof envelope>): Promise<void> {
  await withTenantTx(worker, { tenantId: t, requestId: "test" }, (tx) =>
    consumer.handle({ type: e.type, payload: e }, { client: tx as unknown as pg.PoolClient }),
  );
}

/** Balance, lifetime and status of an account; the projection must always equal the ledger sum. */
async function snap(t: string, customerId: string) {
  const r = await admin.query<{ b: string; s: string; l: string; st: string | null; n: string }>(
    `select coalesce(a.balance, 0)::text as b, a.status as st, a.lifetime_earned::text as l,
       (select coalesce(sum(points), 0) from loyalty.points_ledger where tenant_id = $1 and customer_id = $2)::text as s,
       (select count(*) from loyalty.points_ledger where tenant_id = $1 and customer_id = $2)::text as n
     from (select 1) x left join loyalty.accounts a on a.tenant_id = $1 and a.customer_id = $2`,
    [t, customerId],
  );
  const x = r.rows[0];
  expect(x?.b).toBe(x?.s);
  return { balance: Number(x?.b), status: x?.st, lifetime: Number(x?.l ?? 0), rows: Number(x?.n) };
}
async function events(t: string, type: string): Promise<any[]> {
  const r = await admin.query<{ payload: { data: any } }>(
    "select payload from infra.outbox where tenant_id = $1 and type = $2 order by id",
    [t, type],
  );
  return r.rows.map((x) => x.payload.data);
}

// ---- anonymous loyalty tender ----

describe("loyalty tender on a sale with no customer", () => {
  it("is recorded as a flagged no_customer redemption, debits nobody and lands in the queue", async () => {
    const t = await tenant();
    const e = saleEvent(t, { customerId: null, tender: 50 });
    await deliver(t, e);
    const items = await queue(t);
    expect(items).toMatchObject([
      {
        saleId: (e.data as any).saleId,
        customerId: null,
        points: 50,
        mode: "settled_post_hoc",
        flags: ["no_customer"],
      },
    ]);
    expect(await events(t, "loyalty.redemption.flagged")).toMatchObject([
      { customerId: null, points: 50, flags: ["no_customer"], balanceAfter: 0 },
    ]);
    const ledger = await admin.query("select 1 from loyalty.points_ledger where tenant_id = $1", [
      t,
    ]);
    expect(ledger.rowCount).toBe(0);
    await deliver(t, e); // redelivery
    expect(await queue(t)).toHaveLength(1);
    expect(await events(t, "loyalty.redemption.flagged")).toHaveLength(1);
  });

  it("the table refuses a customer-less row that is not flagged no_customer", async () => {
    const t = await tenant();
    await expect(
      admin.query(
        `insert into loyalty.redemptions (tenant_id, id, sale_id, customer_id, points, value_minor, currency, mode)
         values ($1, $2, $3, null, 1, 1, 'LKR', 'settled_post_hoc')`,
        [t, uuidv7(), uuidv7()],
      ),
    ).rejects.toThrow();
  });
});

// ---- resolve ----

describe("POST /v1/loyalty/redemptions/{id}/resolve", () => {
  async function flagged(t: string) {
    await deliver(t, saleEvent(t, { customerId: null, tender: 50 }));
    return (await queue(t))[0].id as string;
  }

  it("resolves once: out of the queue, audit holds the note, outbox gets redemption.resolved", async () => {
    const t = await tenant();
    const id = await flagged(t);
    const r = await call(t, "manager", "POST", `/redemptions/${id}/resolve`, {
      note: "checked with the cashier",
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id, customerId: null, flags: ["no_customer"] });
    expect(r.body.resolvedAt).toEqual(expect.any(String));
    expect(await queue(t)).toEqual([]);
    const ev = await events(t, "loyalty.redemption.resolved");
    expect(ev).toMatchObject([{ redemptionId: id, customerId: null, resolvedBy: USER }]);
    expect(JSON.stringify(ev)).not.toContain("checked with");
    const audit = await admin.query<{ action: string; reason: string | null }>(
      "select action, reason from audit.audit_log where tenant_id = $1 and entity_id = $2",
      [t, id],
    );
    expect(audit.rows).toEqual([
      { action: "loyalty.redemption.resolved", reason: "checked with the cashier" },
    ]);
    const row = await admin.query("select resolved_by from loyalty.redemptions where id = $1", [
      id,
    ]);
    expect(row.rows[0].resolved_by).toBe(USER);
  });

  it("is 409 when already resolved or never flagged, 404 when missing or another tenant's", async () => {
    const t = await tenant();
    const id = await flagged(t);
    expect((await call(t, "manager", "POST", `/redemptions/${id}/resolve`, {})).status).toBe(200);
    expect((await call(t, "manager", "POST", `/redemptions/${id}/resolve`, {})).status).toBe(409);
    expect(await events(t, "loyalty.redemption.resolved")).toHaveLength(1);

    const c = uuidv7();
    await credit(t, c, 100);
    const saleId = uuidv7();
    await redeem(t, c, 10, saleId);
    const online = await admin.query<{ id: string }>(
      "select id from loyalty.redemptions where tenant_id = $1 and sale_id = $2",
      [t, saleId],
    );
    expect(
      (await call(t, "manager", "POST", `/redemptions/${online.rows[0]?.id ?? ""}/resolve`, {}))
        .status,
    ).toBe(409);

    expect((await call(t, "manager", "POST", `/redemptions/${uuidv7()}/resolve`, {})).status).toBe(
      404,
    );
    const other = await tenant();
    const foreign = await flagged(other);
    expect((await call(t, "manager", "POST", `/redemptions/${foreign}/resolve`, {})).status).toBe(
      404,
    );
  });

  it("needs loyalty:adjust: a reader gets 404 and the row stays open", async () => {
    const t = await tenant();
    const id = await flagged(t);
    expect((await call(t, "reader", "POST", `/redemptions/${id}/resolve`, {})).status).toBe(404);
    expect(await queue(t)).toHaveLength(1);
    expect((await call(t, "reader", "GET", "/redemptions?flagged=true")).status).toBe(200);
  });

  it("rejects a note over 500 characters", async () => {
    const t = await tenant();
    const id = await flagged(t);
    expect(
      (await call(t, "manager", "POST", `/redemptions/${id}/resolve`, { note: "x".repeat(501) }))
        .status,
    ).toBe(422);
  });
});

// ---- customer merge ----

describe("customers.customer.merged", () => {
  it("moves balance and lifetime to the target, closes the source, and a replay is a no-op", async () => {
    const t = await tenant();
    const [src, dst] = [uuidv7(), uuidv7()];
    await credit(t, src, 100);
    await credit(t, dst, 40);
    const e = mergeEvent(t, src, dst);
    await deliver(t, e);
    expect(await snap(t, src)).toMatchObject({
      balance: 0,
      status: "closed",
      lifetime: 0,
      rows: 2,
    });
    expect(await snap(t, dst)).toMatchObject({
      balance: 140,
      status: "active",
      lifetime: 140,
      rows: 2,
    });
    const kinds = await admin.query<{
      customer_id: string;
      entry_kind: string;
      points: string;
      source_type: string;
      source_id: string;
    }>(
      "select customer_id, entry_kind, points::text, source_type, source_id from loyalty.points_ledger where tenant_id = $1 and source_type = 'merge' order by entry_kind",
      [t],
    );
    expect(kinds.rows).toEqual([
      {
        customer_id: dst,
        entry_kind: "merge_in",
        points: "100",
        source_type: "merge",
        source_id: src,
      },
      {
        customer_id: src,
        entry_kind: "merge_out",
        points: "-100",
        source_type: "merge",
        source_id: src,
      },
    ]);
    const adjusted = await events(t, "loyalty.points.adjusted");
    expect(adjusted).toMatchObject([
      { customerId: src, points: -100, balanceAfter: 0 },
      { customerId: dst, points: 100, balanceAfter: 140 },
    ]);

    await deliver(t, e);
    await deliver(t, mergeEvent(t, src, dst));
    expect(await snap(t, src)).toMatchObject({ balance: 0, status: "closed", rows: 2 });
    expect(await snap(t, dst)).toMatchObject({ balance: 140, lifetime: 140, rows: 2 });
    expect(await events(t, "loyalty.points.adjusted")).toHaveLength(2);
  });

  it("a source with no account only records the alias; a source in debt moves its debt", async () => {
    const t = await tenant();
    const [none, dst, debtor] = [uuidv7(), uuidv7(), uuidv7()];
    await credit(t, dst, 10);
    await deliver(t, mergeEvent(t, none, dst));
    expect(await snap(t, dst)).toMatchObject({ balance: 10, rows: 1 });
    await credit(t, debtor, 5);
    await withTenantTx(worker, { tenantId: t, requestId: "x" }, (tx) =>
      post(tx, t, [
        {
          id: uuidv7(),
          customerId: debtor,
          kind: "adjust",
          points: -25,
          sourceType: "seed",
          sourceId: uuidv7(),
          occurredAt: new Date(),
        },
      ]),
    );
    await deliver(t, mergeEvent(t, debtor, dst));
    expect(await snap(t, dst)).toMatchObject({ balance: -10 });
    expect(await snap(t, debtor)).toMatchObject({ balance: 0, status: "closed" });
  });

  it("a sale, a redemption and a lookup for the old id resolve to the target", async () => {
    const t = await tenant(100);
    const [src, dst] = [uuidv7(), uuidv7()];
    await credit(t, src, 100);
    await credit(t, dst, 40);
    await deliver(t, mergeEvent(t, src, dst));

    await deliver(t, saleEvent(t, { customerId: src, line: 1000 })); // earns 10
    expect(await snap(t, dst)).toMatchObject({ balance: 150, lifetime: 150 });
    expect(await snap(t, src)).toMatchObject({ balance: 0, status: "closed" });

    const acct = await call(t, "reader", "GET", `/accounts/${src}`);
    expect(acct.body).toMatchObject({ customerId: dst, balance: 150, status: "active" });

    const saleId = uuidv7();
    const r = await redeem(t, src, 30, saleId);
    expect(r.status).toBe(201);
    expect(r.body.balanceAfter).toBe(120);
    expect(await snap(t, dst)).toMatchObject({ balance: 120 });
    // The sale arrives naming the old id: it settles the online redemption with no mismatch flag.
    await deliver(t, saleEvent(t, { saleId, customerId: src, tender: 30, line: 100 }));
    expect(await events(t, "loyalty.redemption.flagged")).toEqual([]);
    expect(await snap(t, src)).toMatchObject({ balance: 0 });

    // A tender with no online redemption for the old id debits the target.
    await deliver(t, saleEvent(t, { customerId: src, tender: 20, line: 100 }));
    // 121 after the settled hold (its sale earned 1), less 20, plus the 1 this sale earns.
    expect(await snap(t, dst)).toMatchObject({ balance: 102 });
    expect(await snap(t, src)).toMatchObject({ balance: 0, status: "closed" });
  });

  it("a void after the merge gives a held redemption back to the target", async () => {
    const t = await tenant();
    const [src, dst] = [uuidv7(), uuidv7()];
    await credit(t, src, 100);
    const saleId = uuidv7();
    expect((await redeem(t, src, 30, saleId)).status).toBe(201);
    await deliver(t, mergeEvent(t, src, dst)); // moves the 70 left
    expect(await snap(t, dst)).toMatchObject({ balance: 70 });
    await deliver(t, saleEvent(t, { saleId, customerId: src, tender: 30, line: 100 }));
    await deliver(
      t,
      envelope(t, "sales.sale.voided", {
        saleId,
        voidId: uuidv7(),
        occurredAt: "2026-03-01T11:00:00.000Z",
      }),
    );
    expect(await snap(t, dst)).toMatchObject({ balance: 100 });
    expect(await snap(t, src)).toMatchObject({ balance: 0, status: "closed" });
  });

  it("a void that raced a merge (read before the lock, merge commits meanwhile) still credits the target", async () => {
    const t = await tenant();
    const [src, dst] = [uuidv7(), uuidv7()];
    await credit(t, src, 100);
    const saleId = uuidv7();
    expect((await redeem(t, src, 30, saleId)).status).toBe(201);
    await deliver(t, saleEvent(t, { saleId, customerId: src, tender: 30, line: 100 }));
    let release!: () => void;
    let locked!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ready = new Promise<void>((r) => (locked = r));
    // Stands in for a merge consumer mid-flight: holds both locks, commits the alias and the moved points on release.
    const fake = withTenantTx(worker, { tenantId: t, requestId: "fake-merge" }, async (tx) => {
      await lockCustomers(tx, t, [src, dst]);
      locked();
      await gate;
      await tx.query(
        "insert into loyalty.customer_aliases (tenant_id, source_id, target_id, merged_at) values ($1, $2, $3, now())",
        [t, src, dst],
      );
      const base = {
        sourceType: "merge",
        sourceId: src,
        occurredAt: new Date("2026-03-01T10:30:00Z"),
      } as const;
      await post(tx, t, [
        {
          ...base,
          id: uuidv7(),
          customerId: src,
          kind: "merge_out",
          points: -70,
          lifetimeDelta: -100,
        },
        {
          ...base,
          id: uuidv7(),
          customerId: dst,
          kind: "merge_in",
          points: 70,
          lifetimeDelta: 100,
        },
      ]);
    });
    await ready;
    const voided = deliver(
      t,
      envelope(t, "sales.sale.voided", {
        saleId,
        voidId: uuidv7(),
        occurredAt: "2026-03-01T11:00:00.000Z",
      }),
    );
    await new Promise((r) => setTimeout(r, 600)); // the void has read its state and now waits on the lock
    release();
    await Promise.all([fake, voided]);
    expect(await snap(t, dst)).toMatchObject({ balance: 100 });
    expect(await snap(t, src)).toMatchObject({ balance: 0, status: "closed" });
  });

  it("chains collapse: A into B then B into C resolves A to C in one lookup", async () => {
    const t = await tenant();
    const [a, b, c] = [uuidv7(), uuidv7(), uuidv7()];
    await credit(t, a, 10);
    await credit(t, b, 20);
    await deliver(t, mergeEvent(t, a, b));
    await deliver(t, mergeEvent(t, b, c));
    const al = await admin.query(
      "select source_id, target_id from loyalty.customer_aliases where tenant_id = $1 order by source_id",
      [t],
    );
    expect(al.rows.every((x) => x.target_id === c)).toBe(true);
    expect(al.rowCount).toBe(2);
    expect(await snap(t, c)).toMatchObject({ balance: 30, lifetime: 30 });
    expect((await call(t, "reader", "GET", `/accounts/${a}`)).body).toMatchObject({
      customerId: c,
      balance: 30,
    });
  });

  it("another tenant's aliases never resolve", async () => {
    const [t1, t2] = [await tenant(), await tenant()];
    const [src, dst] = [uuidv7(), uuidv7()];
    await credit(t1, src, 10);
    await deliver(t1, mergeEvent(t1, src, dst));
    expect((await call(t2, "reader", "GET", `/accounts/${src}`)).body).toMatchObject({
      customerId: src,
      balance: 0,
    });
  });
});

describe("merge keeps expiry (ADR 0029 decision 1)", () => {
  const lot = (t: string, customerId: string, points: number, expiresAt: Date | null) =>
    withTenantTx(worker, { tenantId: t, requestId: "seed" }, (tx) =>
      post(tx, t, [
        {
          id: uuidv7(),
          customerId,
          kind: "earn",
          points,
          sourceType: "seed",
          sourceId: uuidv7(),
          occurredAt: new Date("2026-01-01T00:00:00Z"),
          expiresAt,
        },
      ]),
    );
  const expiring = async (months: number) => {
    const t = await tenant(1000);
    await admin.query("update loyalty.settings set expiry_months = $2 where tenant_id = $1", [
      t,
      months,
    ]);
    return t;
  };
  const sweepAt = (iso: string) => runExpirySweep({ pool: worker, now: () => new Date(iso) });
  const mergeIns = async (t: string, customerId: string) =>
    (
      await admin.query<{
        points: string;
        expires_at: Date | null;
        source_line: number;
        origin_id: string | null;
      }>(
        `select points::text, expires_at, source_line, origin_id from loyalty.points_ledger
         where tenant_id = $1 and customer_id = $2 and entry_kind = 'merge_in' order by source_line`,
        [t, customerId],
      )
    ).rows;
  const voidAt = (t: string, saleId: string, iso: string) =>
    deliver(t, {
      ...envelope(t, "sales.sale.voided", { saleId, voidId: uuidv7(), occurredAt: iso }),
    });

  it("posts one merge_in per open lot with its expiry; the sweep later expires the early lot on the target", async () => {
    const t = await expiring(12);
    const [a, b] = [uuidv7(), uuidv7()];
    await lot(t, a, 40, new Date("2027-01-01T00:00:00Z"));
    await lot(t, a, 60, new Date("2027-03-01T00:00:00Z"));
    await lot(t, b, 25, null);
    const e = mergeEvent(t, a, b);
    await deliver(t, e);
    const rows = await mergeIns(t, b);
    expect(rows.map((r) => [r.points, r.expires_at?.toISOString(), r.source_line])).toEqual([
      ["40", "2027-01-01T00:00:00.000Z", 0],
      ["60", "2027-03-01T00:00:00.000Z", 1],
    ]);
    expect(await snap(t, a)).toMatchObject({ balance: 0, status: "closed", lifetime: 0 });
    expect(await snap(t, b)).toMatchObject({ balance: 125, lifetime: 125 });
    await sweepAt("2027-01-15T00:00:00Z");
    expect(await snap(t, b)).toMatchObject({ balance: 85 });
    await sweepAt("2027-03-02T00:00:00Z");
    expect(await snap(t, b)).toMatchObject({ balance: 25 });
    // redelivery is a no-op
    await deliver(t, e);
    expect(await mergeIns(t, b)).toHaveLength(2);
    expect(await snap(t, b)).toMatchObject({ balance: 25 });
  });

  it("spent points come off the oldest lot first, and a lot already merged keeps its origin through a second merge", async () => {
    const t = await expiring(12);
    const [a, b, c] = [uuidv7(), uuidv7(), uuidv7()];
    await lot(t, a, 40, new Date("2027-01-01T00:00:00Z"));
    await lot(t, a, 60, new Date("2027-03-01T00:00:00Z"));
    await withTenantTx(worker, { tenantId: t, requestId: "x" }, (tx) =>
      post(tx, t, [
        {
          id: uuidv7(),
          customerId: a,
          kind: "redeem",
          points: -50,
          sourceType: "sale",
          sourceId: uuidv7(),
          occurredAt: new Date("2026-02-01T00:00:00Z"),
        },
      ]),
    );
    await deliver(t, mergeEvent(t, a, b));
    const first = await mergeIns(t, b);
    expect(first.map((r) => [r.points, r.expires_at?.toISOString()])).toEqual([
      ["50", "2027-03-01T00:00:00.000Z"],
    ]);
    await deliver(t, mergeEvent(t, b, c));
    const second = await mergeIns(t, c);
    expect(second.map((r) => [r.points, r.expires_at?.toISOString()])).toEqual([
      ["50", "2027-03-01T00:00:00.000Z"],
    ]);
    expect(first[0]?.origin_id).not.toBeNull();
    expect(second[0]?.origin_id).toBe(first[0]?.origin_id);
    expect(await snap(t, c)).toMatchObject({ balance: 50 });
  });

  it("the carried-lot lookup is served by points_ledger_origin_idx", async () => {
    const t = await expiring(12);
    await lot(t, uuidv7(), 5, null);
    await admin.query("analyze loyalty.points_ledger");
    const plan = await withTenantTx(pool, { tenantId: t, requestId: "explain" }, async (tx) => {
      await tx.query("set local enable_seqscan = off");
      const r = await tx.query<{ "QUERY PLAN": string }>(
        "explain select id from loyalty.points_ledger where tenant_id = $1 and origin_id = $2",
        [t, uuidv7()],
      );
      return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("points_ledger_origin_idx");
  });

  it("a void after the merge reverses exactly the earn", async () => {
    const t = await expiring(3);
    const [a, b] = [uuidv7(), uuidv7()];
    const sale = uuidv7();
    await credit(t, b, 100);
    await deliver(
      t,
      saleEvent(t, { saleId: sale, customerId: a, line: 50_000, at: "2027-03-01T09:59:00.000Z" }),
    );
    expect(await snap(t, a)).toMatchObject({ balance: 50 });
    await deliver(t, mergeEvent(t, a, b));
    expect(await snap(t, b)).toMatchObject({ balance: 150 });
    await voidAt(t, sale, "2027-03-02T00:00:00.000Z");
    expect(await snap(t, b)).toMatchObject({ balance: 100 });
    const rev = await admin.query(
      "select customer_id, points::text from loyalty.points_ledger where tenant_id = $1 and entry_kind = 'reverse_earn'",
      [t],
    );
    expect(rev.rows).toEqual([{ customer_id: b, points: "-50" }]);
  });

  it("a void after part of the carried lot expired reverses only the live part", async () => {
    const t = await expiring(3);
    const [a, b] = [uuidv7(), uuidv7()];
    const sale = uuidv7();
    await credit(t, b, 100);
    await deliver(
      t,
      saleEvent(t, { saleId: sale, customerId: a, line: 50_000, at: "2027-03-01T09:59:00.000Z" }),
    ); // expires 2027-06-01T09:59Z
    await deliver(t, mergeEvent(t, a, b));
    await withTenantTx(worker, { tenantId: t, requestId: "x" }, (tx) =>
      post(tx, t, [
        {
          id: uuidv7(),
          customerId: b,
          kind: "redeem",
          points: -20,
          sourceType: "sale",
          sourceId: uuidv7(),
          occurredAt: new Date("2027-04-01T00:00:00Z"),
        },
      ]),
    );
    await voidAt(t, sale, "2027-06-15T00:00:00.000Z");
    // 100 + 50 - 20 redeemed - 30 expired (50 lapsed, 20 of it was spent) - 20 live reversal
    expect(await snap(t, b)).toMatchObject({ balance: 80 });
    const rev = await admin.query<{ points: string }>(
      "select points::text from loyalty.points_ledger where tenant_id = $1 and entry_kind = 'reverse_earn'",
      [t],
    );
    expect(rev.rows).toEqual([{ points: "-20" }]);
  });

  it("a void after the whole carried lot expired reverses nothing more", async () => {
    const t = await expiring(3);
    const [a, b] = [uuidv7(), uuidv7()];
    const sale = uuidv7();
    await credit(t, b, 100);
    await deliver(
      t,
      saleEvent(t, { saleId: sale, customerId: a, line: 50_000, at: "2027-03-01T09:59:00.000Z" }),
    );
    await deliver(t, mergeEvent(t, a, b));
    await voidAt(t, sale, "2027-07-01T00:00:00.000Z");
    expect(await snap(t, b)).toMatchObject({ balance: 100 });
    const rev = await admin.query(
      "select 1 from loyalty.points_ledger where tenant_id = $1 and entry_kind = 'reverse_earn'",
      [t],
    );
    expect(rev.rowCount).toBe(0);
  });
});
