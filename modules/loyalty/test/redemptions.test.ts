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
import { expireSourceId } from "../src/ctx.ts";
import { createLoyaltyModule, post, runAbandonSweep, runExpirySweep } from "../src/index.ts";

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
  pool = createPool(db.url("app"), { max: 12 });
  worker = createPool(db.url("worker"), { max: 4 });
  admin = createPool(db.url("admin"));
});
afterAll(async () => {
  await Promise.all([pool.end(), worker.end(), admin.end()]);
  await db.drop();
});

// ---- fixtures ----

interface Seed {
  earnMinorPerPoint?: number;
  pointValueMinor?: number;
  expiryMonths?: number | null;
  capBps?: number;
  capMaxMinor?: number | null;
  ttlMinutes?: number;
}
async function tenant(seed: Seed = {}): Promise<string> {
  const t = uuidv7();
  await admin.query(
    `insert into loyalty.settings (tenant_id, enabled, currency, earn_minor_per_point, point_value_minor, expiry_months,
       offline_cap_bps, offline_cap_max_minor, pending_ttl_minutes)
     values ($1, true, 'LKR', $2, $3, $4, $5, $6, $7)`,
    [
      t,
      seed.earnMinorPerPoint ?? 1_000_000, // earns nothing unless a test wants it
      seed.pointValueMinor ?? 1,
      seed.expiryMonths ?? null,
      seed.capBps ?? 10_000,
      seed.capMaxMinor ?? null,
      seed.ttlMinutes ?? 60,
    ],
  );
  return t;
}

const credit = (t: string, customerId: string, points: number, expiresAt?: Date) =>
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
        expiresAt: expiresAt ?? null,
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
    c.set("requestId", "req-loyalty-test");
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
    const problem = toProblem(err, "req-loyalty-test");
    return c.json(problem, problem.status as 404);
  });
  return app;
}

interface RedeemBody {
  id?: string;
  customerId: string;
  saleId?: string;
  points?: number;
  rewardId?: string;
}
async function redeem(t: string, body: RedeemBody, role = "cashier", key = `k-${uuidv7()}`) {
  const res = await appFor(t, role).request("/v1/loyalty/redemptions", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ id: uuidv7(), saleId: uuidv7(), ...body }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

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
    saleId: string;
    customerId: string | null;
    tender?: number;
    line?: number;
    currency?: string;
  },
) {
  return envelope(t, "sales.sale.completed", {
    saleId: o.saleId,
    customerId: o.customerId,
    currency: o.currency ?? "LKR",
    completedAt: "2026-03-01T09:59:00.000Z",
    lines: [{ line: 0, totalMinor: o.line ?? 1000, taxMinor: 0, discountMinor: 0 }],
    tenders:
      o.tender === undefined
        ? [{ kind: "cash", amountMinor: 1000 }]
        : [{ kind: "loyalty", amountMinor: o.tender }],
  });
}
const voidEvent = (t: string, saleId: string) =>
  envelope(t, "sales.sale.voided", {
    saleId,
    voidId: uuidv7(),
    occurredAt: "2026-03-01T11:00:00.000Z",
  });

async function deliver(t: string, e: ReturnType<typeof envelope>): Promise<void> {
  await withTenantTx(worker, { tenantId: t, requestId: "test" }, (tx) =>
    consumer.handle({ type: e.type, payload: e }, { client: tx as unknown as pg.PoolClient }),
  );
}

async function balance(t: string, customerId: string): Promise<number> {
  const r = await admin.query<{ b: string; s: string }>(
    `select coalesce((select balance from loyalty.accounts where tenant_id = $1 and customer_id = $2), 0)::text as b,
            coalesce((select sum(points) from loyalty.points_ledger where tenant_id = $1 and customer_id = $2), 0)::text as s`,
    [t, customerId],
  );
  // The projection must always equal the ledger sum.
  expect(r.rows[0]?.b).toBe(r.rows[0]?.s);
  return Number(r.rows[0]?.b);
}
async function events(t: string, type: string): Promise<any[]> {
  const r = await admin.query<{ payload: { data: any } }>(
    "select payload from infra.outbox where tenant_id = $1 and type = $2 order by id",
    [t, type],
  );
  return r.rows.map((x) => x.payload.data);
}
const later = (ms: number) => ({ pool: worker, now: () => new Date(Date.now() + ms) });
const DAY = 86_400_000;

// ---- online redemption ----

describe("POST /v1/loyalty/redemptions", () => {
  it("is 404 for a caller without loyalty:redeem, before the body is read", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 100);
    const r = await redeem(t, { customerId: c, points: 10 }, "reader");
    expect(r.status).toBe(404);
    expect(await balance(t, c)).toBe(100);
  });

  it("debits the points, answers with the new balance and emits points.redeemed", async () => {
    const t = await tenant({ pointValueMinor: 5 });
    const c = uuidv7();
    await credit(t, c, 100);
    const saleId = uuidv7();
    const r = await redeem(t, { customerId: c, saleId, points: 30 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ points: 30, valueMinor: 150, balanceAfter: 70 });
    expect(await balance(t, c)).toBe(70);
    expect(await events(t, "loyalty.points.redeemed")).toMatchObject([
      {
        customerId: c,
        saleId,
        points: 30,
        valueMinor: 150,
        mode: "online",
        flags: [],
        balanceAfter: 70,
      },
    ]);
  });

  it("refuses with 409 INSUFFICIENT_POINTS and writes nothing", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 50);
    const r = await redeem(t, { customerId: c, points: 51 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("INSUFFICIENT_POINTS");
    expect(await balance(t, c)).toBe(50);
    expect(await events(t, "loyalty.points.redeemed")).toEqual([]);
    expect((await redeem(t, { customerId: uuidv7(), points: 1 })).status).toBe(409); // no account at all
  });

  it("redeems a reward at its fixed cost and value", async () => {
    const t = await tenant({ pointValueMinor: 1 });
    const c = uuidv7();
    await credit(t, c, 500);
    const rewardId = uuidv7();
    await admin.query(
      "insert into loyalty.rewards (tenant_id, id, name, cost_points, value_minor, currency) values ($1, $2, 'Coffee', 200, 450, 'LKR')",
      [t, rewardId],
    );
    const r = await redeem(t, { customerId: c, rewardId });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ points: 200, valueMinor: 450, balanceAfter: 300 });
    expect((await redeem(t, { customerId: c, rewardId: uuidv7() })).status).toBe(404);
  });

  it("N parallel requests against a balance that affords exactly k: exactly k succeed, the balance never goes below 0", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 350);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => redeem(t, { customerId: c, points: 100 })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    const refused = results.filter((r) => r.status !== 201);
    expect(refused).toHaveLength(7);
    expect(refused.every((r) => r.status === 409 && r.body.code === "INSUFFICIENT_POINTS")).toBe(
      true,
    );
    expect(await balance(t, c)).toBe(50);
  });

  it("is idempotent on the client id: a replay returns the first result and debits once; a different request is a 409", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 100);
    const body = { id: uuidv7(), customerId: c, saleId: uuidv7(), points: 40 };
    const first = await redeem(t, body);
    const again = await redeem(t, body); // a fresh Idempotency-Key: the redemption id decides
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await balance(t, c)).toBe(60);
    expect(await events(t, "loyalty.points.redeemed")).toHaveLength(1);

    const other = await redeem(t, { ...body, points: 41 });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe("CONFLICT");
    expect((await redeem(t, { ...body, id: uuidv7() })).status).toBe(409); // same sale, another redemption id
    expect(await balance(t, c)).toBe(60);

    const parallel = { id: uuidv7(), customerId: c, saleId: uuidv7(), points: 10 };
    await Promise.all([redeem(t, parallel), redeem(t, parallel), redeem(t, parallel)]);
    expect(await balance(t, c)).toBe(50);
  });
});

// ---- settlement on sale.completed ----

describe("settlement of a loyalty tender", () => {
  it("a matching tender settles the online redemption without a second debit or a flag", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 300);
    const saleId = uuidv7();
    await redeem(t, { customerId: c, saleId, points: 100 });
    const e = saleEvent(t, { saleId, customerId: c, tender: 100 });
    await deliver(t, e);
    await deliver(t, e);
    expect(await balance(t, c)).toBe(200);
    expect(await events(t, "loyalty.redemption.flagged")).toEqual([]);
    expect(await events(t, "loyalty.points.redeemed")).toHaveLength(1);
  });

  it("a tender of another amount is flagged tender_mismatch and never throws", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 300);
    const saleId = uuidv7();
    await redeem(t, { customerId: c, saleId, points: 100 });
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 90 }));
    expect(await balance(t, c)).toBe(200);
    expect(await events(t, "loyalty.redemption.flagged")).toMatchObject([
      { customerId: c, saleId, flags: ["tender_mismatch"] },
    ]);
  });

  it("with no redemption, debits in full after the fact: debt plus an insufficient_balance flag", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 200);
    const saleId = uuidv7();
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 500 }));
    expect(await balance(t, c)).toBe(-300);
    expect(await events(t, "loyalty.points.redeemed")).toMatchObject([
      {
        customerId: c,
        saleId,
        points: 500,
        mode: "settled_post_hoc",
        flags: expect.arrayContaining(["insufficient_balance"]),
      },
    ]);
    expect(await events(t, "loyalty.redemption.flagged")).toMatchObject([
      { flags: expect.arrayContaining(["insufficient_balance"]) },
    ]);
    // the debt blocks a new online redemption, even one the balance "before the debt" would cover
    await credit(t, c, 100);
    const blocked = await redeem(t, { customerId: c, points: 1 });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("INSUFFICIENT_POINTS");
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 500 })); // redelivery
    expect(await balance(t, c)).toBe(-200);
  });

  it("flags over_cap against the server's own balance: 60 of 100 at a 50% cap, 40 is clean", async () => {
    const t = await tenant({ capBps: 5000 });
    const [over, fine] = [uuidv7(), uuidv7()];
    await credit(t, over, 100);
    await credit(t, fine, 100);
    await deliver(t, saleEvent(t, { saleId: uuidv7(), customerId: over, tender: 60 }));
    await deliver(t, saleEvent(t, { saleId: uuidv7(), customerId: fine, tender: 40 }));
    expect(await balance(t, over)).toBe(40);
    expect(await events(t, "loyalty.redemption.flagged")).toMatchObject([
      { customerId: over, flags: ["over_cap"] },
    ]);
  });

  it("two terminals that each take half the balance both post, and the second is flagged", async () => {
    const t = await tenant({ capBps: 5000 });
    const c = uuidv7();
    await credit(t, c, 100);
    await deliver(t, saleEvent(t, { saleId: uuidv7(), customerId: c, tender: 50 }));
    await deliver(t, saleEvent(t, { saleId: uuidv7(), customerId: c, tender: 50 }));
    expect(await balance(t, c)).toBe(0);
    expect(await events(t, "loyalty.redemption.flagged")).toMatchObject([
      { customerId: c, points: 50, flags: ["over_cap"] },
    ]);
  });

  it("an erased (closed) account is flagged account_closed", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 100);
    await deliver(t, envelope(t, "customers.customer.erased", { customerId: c }));
    await deliver(t, saleEvent(t, { saleId: uuidv7(), customerId: c, tender: 10 }));
    expect(await balance(t, c)).toBe(-10);
    expect((await events(t, "loyalty.redemption.flagged"))[0].flags).toContain("account_closed");
  });

  it("a void restores the tendered redemption once", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 300);
    const saleId = uuidv7();
    await redeem(t, { customerId: c, saleId, points: 100 });
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 100 }));
    const v = voidEvent(t, saleId);
    await deliver(t, v);
    await deliver(t, v);
    await deliver(t, voidEvent(t, saleId)); // a second void id for the same sale
    expect(await balance(t, c)).toBe(300);
    expect(await events(t, "loyalty.points.reversed")).toMatchObject([
      { customerId: c, kind: "redeem", sourceType: "voided", points: 100 },
    ]);
  });
});

// ---- abandon sweep ----

describe("abandon sweep", () => {
  it("releases a hold whose sale never arrived, once, and leaves a fresh hold alone", async () => {
    const t = await tenant({ ttlMinutes: 60 });
    const c = uuidv7();
    await credit(t, c, 300);
    await redeem(t, { customerId: c, points: 100 });
    expect(await runAbandonSweep(later(30 * 60_000))).toBe(0); // within the ttl
    expect(await balance(t, c)).toBe(200);
    expect(await runAbandonSweep(later(2 * DAY))).toBeGreaterThanOrEqual(1);
    expect(await balance(t, c)).toBe(300);
    await runAbandonSweep(later(2 * DAY));
    expect(await balance(t, c)).toBe(300);
    expect(await events(t, "loyalty.points.reversed")).toMatchObject([
      { kind: "redeem", sourceType: "abandoned", points: 100 },
    ]);
  });

  it("does not release a hold that its sale settled, and a late sale after release re-debits", async () => {
    const t = await tenant({ ttlMinutes: 60 });
    const c = uuidv7();
    await credit(t, c, 150);
    const settled = uuidv7();
    await redeem(t, { customerId: c, saleId: settled, points: 50 });
    await deliver(t, saleEvent(t, { saleId: settled, customerId: c, tender: 50 }));
    const lateSale = uuidv7();
    await redeem(t, { customerId: c, saleId: lateSale, points: 100 });
    expect(await balance(t, c)).toBe(0);
    await runAbandonSweep(later(2 * DAY));
    expect(await balance(t, c)).toBe(100); // only the unsettled hold came back
    await deliver(t, saleEvent(t, { saleId: lateSale, customerId: c, tender: 100 }));
    expect(await balance(t, c)).toBe(0);
  });
});

// ---- expiry ----

describe("expiry sweep", () => {
  const NOW = new Date("2027-06-15T12:00:00.000Z");
  const sweep = () => runExpirySweep({ pool: worker, now: () => NOW });

  it("expires a credit whose expires_at is exactly now and not one a millisecond later", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const [a, b] = [uuidv7(), uuidv7()];
    await credit(t, a, 100, NOW);
    await credit(t, b, 100, new Date(NOW.getTime() + 1));
    await sweep();
    expect(await balance(t, a)).toBe(0);
    expect(await balance(t, b)).toBe(100);
    expect(await events(t, "loyalty.points.expired")).toMatchObject([
      { customerId: a, points: -100, balanceAfter: 0 },
    ]);
  });

  it("a rerun is a no-op, and a credit that lapsed in between is expired by the next run, same day or not", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const c = uuidv7();
    await credit(t, c, 100, new Date(NOW.getTime() - 3_600_000));
    await credit(t, c, 40, new Date(NOW.getTime() + 60_000));
    await sweep();
    await sweep();
    expect(await balance(t, c)).toBe(40);
    expect(await events(t, "loyalty.points.expired")).toHaveLength(1);
    // Same UTC day, second credit lapsed: the expire id follows the cumulative total, not the date, so it posts now
    // (the old per-day id dropped it and the next day picked it up).
    await runExpirySweep({ pool: worker, now: () => new Date(NOW.getTime() + 120_000) });
    expect(await balance(t, c)).toBe(0);
    await runExpirySweep({ pool: worker, now: () => new Date(NOW.getTime() + DAY) });
    expect(await balance(t, c)).toBe(0);
    expect(await events(t, "loyalty.points.expired")).toHaveLength(2);
  });

  it("only expires what was not already spent", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const c = uuidv7();
    await credit(t, c, 100, new Date(NOW.getTime() - 1000));
    await credit(t, c, 30); // never expires
    await withTenantTx(worker, { tenantId: t, requestId: "x" }, (tx) =>
      post(tx, t, [
        {
          id: uuidv7(),
          customerId: c,
          kind: "redeem",
          points: -70,
          sourceType: "redemption",
          sourceId: uuidv7(),
          occurredAt: new Date("2026-01-01T00:00:00Z"),
        },
      ]),
    );
    await sweep();
    expect(await balance(t, c)).toBe(30); // balance 60: E=100 less the 70 spent = 30 lapse
    await sweep();
    expect(await balance(t, c)).toBe(30);
  });

  it("a voided change-to-points credit cancels the round-up, not the expiring points (ADR 0037)", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const c = uuidv7();
    await credit(t, c, 100, new Date(NOW.getTime() - 1000));
    const sale = uuidv7();
    const at = new Date("2026-01-01T00:00:00Z");
    await withTenantTx(worker, { tenantId: t, requestId: "x" }, (tx) =>
      post(tx, t, [
        {
          id: uuidv7(),
          customerId: c,
          kind: "roundup",
          points: 30,
          sourceType: "sale",
          sourceId: sale,
          occurredAt: at,
        },
        {
          id: uuidv7(),
          customerId: c,
          kind: "reverse_roundup",
          points: -30,
          sourceType: "void",
          sourceId: uuidv7(),
          occurredAt: at,
        },
      ]),
    );
    await sweep();
    // Counted as spending, the void would have used 30 of the lapsed points and left 30 that never expire.
    expect(await balance(t, c)).toBe(0);
  });

  it("points that expired but are not swept yet cannot be spent online", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const c = uuidv7();
    await credit(t, c, 100, new Date("2020-01-01T00:00:00Z"));
    await credit(t, c, 20);
    const r = await redeem(t, { customerId: c, points: 30 });
    expect(r.status).toBe(409);
    expect((await redeem(t, { customerId: c, points: 20 })).status).toBe(201);
    // The redeem posts the pending expiry of the 100 with its debit, so the lapsed points are not resurrected:
    // 100 expired + 20 fresh - 100 expired - 20 spent = 0 (the old expectation of 100 counted the expired lot as live).
    expect(await balance(t, c)).toBe(0);
    await runExpirySweep(later(DAY));
    expect(await balance(t, c)).toBe(0);
    expect(await events(t, "loyalty.points.expired")).toMatchObject([
      { customerId: c, points: -100 },
    ]);
  });
});

describe("reversing an earn that already expired", () => {
  it("does not take the expired points a second time", async () => {
    const t = await tenant({ expiryMonths: 12, earnMinorPerPoint: 10 });
    const c = uuidv7();
    const saleId = uuidv7();
    await deliver(t, saleEvent(t, { saleId, customerId: c })); // 1000 minor / 10 = 100 points, lapse in 12 months
    expect(await balance(t, c)).toBe(100);
    await runExpirySweep(later(400 * DAY));
    expect(await balance(t, c)).toBe(0);
    await deliver(t, returnEvent(t, saleId, 1000, [{ kind: "cash", amountMinor: 1000 }]));
    expect(await balance(t, c)).toBe(0); // the expire already took them: no -100 on top
  });
});

describe("expiry and debt", () => {
  it("never expires into debt: a customer already in debt loses nothing more", async () => {
    const NOW = new Date("2028-01-10T00:00:00.000Z");
    const t = await tenant({ expiryMonths: 12 });
    const c = uuidv7();
    await credit(t, c, 100, new Date(NOW.getTime() - 1000));
    await deliver(t, saleEvent(t, { saleId: uuidv7(), customerId: c, tender: 150 })); // post-hoc: balance -50
    await runExpirySweep({ pool: worker, now: () => NOW });
    expect(await balance(t, c)).toBe(-50);
    expect(await events(t, "loyalty.points.expired")).toEqual([]);
  });
});

// ---- review fixes ----

const returnEvent = (
  t: string,
  saleId: string,
  refundMinor: number,
  tenders: { kind: string; amountMinor: number }[],
) =>
  envelope(t, "sales.return.completed", {
    returnId: uuidv7(),
    saleId,
    occurredAt: "2026-03-01T12:00:00.000Z",
    lines: [{ saleLine: 0, refundMinor, taxMinor: 0 }],
    tenders,
  });
const erasedEvent = (t: string, customerId: string) =>
  envelope(t, "customers.customer.erased", { customerId });
const accountStatus = async (t: string, c: string) =>
  (
    await admin.query<{ status: string }>(
      "select status from loyalty.accounts where tenant_id = $1 and customer_id = $2",
      [t, c],
    )
  ).rows[0]?.status;

describe("void after an abandoned hold", () => {
  it("restores the post-hoc re-debit of the late sale", async () => {
    const t = await tenant({ ttlMinutes: 60 });
    const c = uuidv7();
    await credit(t, c, 300);
    const saleId = uuidv7();
    await redeem(t, { customerId: c, saleId, points: 100 });
    await runAbandonSweep(later(2 * DAY));
    expect(await balance(t, c)).toBe(300);
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 100 }));
    expect(await balance(t, c)).toBe(200);
    await deliver(t, voidEvent(t, saleId));
    expect(await balance(t, c)).toBe(300);
  });

  it("an abandoned hold whose sale had no loyalty tender is not restored twice", async () => {
    const t = await tenant({ ttlMinutes: 60 });
    const c = uuidv7();
    await credit(t, c, 300);
    const saleId = uuidv7();
    await redeem(t, { customerId: c, saleId, points: 100 });
    await runAbandonSweep(later(2 * DAY));
    await deliver(t, saleEvent(t, { saleId, customerId: c }));
    await deliver(t, voidEvent(t, saleId));
    expect(await balance(t, c)).toBe(300);
  });
});

describe("tender customer versus redemption customer", () => {
  it("flags tender_mismatch when the sale is for another customer or none", async () => {
    const t = await tenant();
    const [a, b] = [uuidv7(), uuidv7()];
    await credit(t, a, 300);
    const [s1, s2] = [uuidv7(), uuidv7()];
    await redeem(t, { customerId: a, saleId: s1, points: 100 });
    await redeem(t, { customerId: a, saleId: s2, points: 50 });
    await deliver(t, saleEvent(t, { saleId: s1, customerId: b, tender: 100 }));
    await deliver(t, saleEvent(t, { saleId: s2, customerId: null, tender: 50 }));
    expect(await events(t, "loyalty.redemption.flagged")).toMatchObject([
      { customerId: a, saleId: s1, flags: ["tender_mismatch"] },
      { customerId: a, saleId: s2, flags: ["tender_mismatch"] },
    ]);
  });

  it("crossed customers on concurrent sales never deadlock", async () => {
    const t = await tenant();
    const [a, b] = [uuidv7(), uuidv7()];
    await credit(t, a, 10_000);
    await credit(t, b, 10_000);
    for (let i = 0; i < 6; i++) {
      const [s1, s2] = [uuidv7(), uuidv7()];
      await redeem(t, { customerId: a, saleId: s1, points: 10 });
      await redeem(t, { customerId: b, saleId: s2, points: 10 });
      await Promise.all([
        deliver(t, saleEvent(t, { saleId: s1, customerId: b, tender: 10, line: 5000 })),
        deliver(t, saleEvent(t, { saleId: s2, customerId: a, tender: 10, line: 5000 })),
      ]);
    }
  });
});

describe("erased (closed) accounts stay at zero", () => {
  it("an abandon sweep or a void after erasure credits nothing", async () => {
    const t = await tenant({ ttlMinutes: 60 });
    const c = uuidv7();
    await credit(t, c, 300);
    const held = uuidv7();
    const sold = uuidv7();
    await redeem(t, { customerId: c, saleId: held, points: 100 });
    await redeem(t, { customerId: c, saleId: sold, points: 50 });
    await deliver(t, saleEvent(t, { saleId: sold, customerId: c, tender: 50 }));
    await deliver(t, erasedEvent(t, c));
    expect(await balance(t, c)).toBe(0);
    await runAbandonSweep(later(2 * DAY));
    await deliver(t, voidEvent(t, sold));
    expect(await balance(t, c)).toBe(0);
    expect(await accountStatus(t, c)).toBe("closed");
  });
});

describe("expiry after a restore", () => {
  it("restored points carry their own expiry and are not lapsed with the original credit", async () => {
    const NOW = new Date("2027-06-15T12:00:00.000Z");
    const t = await tenant({ expiryMonths: 120, ttlMinutes: 60 });
    const c = uuidv7();
    await credit(t, c, 100, new Date(NOW.getTime() - 1000)); // lapses before the sweep
    const saleId = uuidv7();
    await redeem(t, { customerId: c, saleId, points: 100 });
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 100 }));
    await deliver(t, voidEvent(t, saleId)); // +100 restored with a fresh expiry
    expect(await balance(t, c)).toBe(100);
    await runExpirySweep({ pool: worker, now: () => NOW });
    expect(await balance(t, c)).toBe(100);
  });

  it("a back-dated earn from a late sync still lapses", async () => {
    const t = await tenant({ earnMinorPerPoint: 1, expiryMonths: 1 });
    const c = uuidv7();
    const now = () => new Date(Date.now() + 60_000);
    await runExpirySweep({ pool: worker, now }); // moves the watermark to today
    await deliver(t, saleEvent(t, { saleId: uuidv7(), customerId: c })); // completed 2026-03-01: long expired
    expect(await balance(t, c)).toBe(1000);
    await runExpirySweep({ pool: worker, now });
    expect(await balance(t, c)).toBe(0);
  });
});

describe("offline cap window", () => {
  it("a released hold does not count against the cap of a late post-hoc redemption", async () => {
    const t = await tenant({ capBps: 5000, ttlMinutes: 1440 });
    const c = uuidv7();
    await credit(t, c, 100);
    const saleId = uuidv7();
    await redeem(t, { customerId: c, saleId, points: 40 });
    await runAbandonSweep(later(2 * DAY));
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 40 }));
    expect(await events(t, "loyalty.redemption.flagged")).toEqual([]);
    expect(await balance(t, c)).toBe(60);
  });
});

describe("return refunded to a loyalty tender", () => {
  it("gives redeemed points back pro rata, once per return", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 300);
    const saleId = uuidv7();
    await redeem(t, { customerId: c, saleId, points: 100 });
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 100 }));
    expect(await balance(t, c)).toBe(200);
    const r = returnEvent(t, saleId, 40, [{ kind: "loyalty", amountMinor: 40 }]);
    await deliver(t, r);
    await deliver(t, r);
    expect(await balance(t, c)).toBe(240);
    await deliver(t, returnEvent(t, saleId, 500, [{ kind: "loyalty", amountMinor: 500 }]));
    expect(await balance(t, c)).toBe(300); // capped at what is still debited
    await deliver(t, returnEvent(t, saleId, 10, [{ kind: "cash", amountMinor: 10 }]));
    expect(await balance(t, c)).toBe(300);
  });
});

describe("loyalty tender in another currency", () => {
  it("is flagged currency_mismatch, never debited, and recorded once", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 300);
    const saleId = uuidv7();
    const e = saleEvent(t, { saleId, customerId: c, tender: 100, currency: "USD" });
    await deliver(t, e);
    await deliver(t, e);
    expect(await balance(t, c)).toBe(300);
    expect(await events(t, "loyalty.redemption.flagged")).toMatchObject([
      { customerId: c, saleId, flags: ["currency_mismatch"] },
    ]);
    const r = await admin.query(
      "select flags from loyalty.redemptions where tenant_id = $1 and sale_id = $2",
      [t, saleId],
    );
    expect(r.rows).toEqual([{ flags: ["currency_mismatch"] }]);
    const p = await admin.query(
      "select 1 from loyalty.sale_postings where tenant_id = $1 and sale_id = $2",
      [t, saleId],
    );
    expect(p.rowCount).toBe(1);
  });
});

describe("void touching two customers", () => {
  it("restores one's redemption and reverses the other's earn, locking customers in sorted order", async () => {
    const t = await tenant({ earnMinorPerPoint: 1 });
    const [a, b] = [uuidv7(), uuidv7()]; // a < b
    await credit(t, b, 300);
    const saleId = uuidv7();
    await redeem(t, { customerId: b, saleId, points: 100 }); // redemption: b; the sale is for a
    await deliver(t, saleEvent(t, { saleId, customerId: a, tender: 100, line: 1000 }));
    expect(await balance(t, b)).toBe(200);
    const earned = await balance(t, a);
    expect(earned).toBeGreaterThan(0);

    const locks: string[] = [];
    await withTenantTx(worker, { tenantId: t, requestId: "test" }, (tx) => {
      const spy = new Proxy(tx as unknown as pg.PoolClient, {
        get: (target, prop, recv) => {
          if (prop !== "query") return Reflect.get(target, prop, recv);
          return (text: unknown, params?: unknown[]) => {
            const k = typeof params?.[0] === "string" ? params[0] : "";
            if (String(text).includes("pg_advisory_xact_lock") && k.includes(":customer:"))
              locks.push(k.slice(k.lastIndexOf(":") + 1));
            return (target.query as (...x: unknown[]) => unknown)(text, params);
          };
        },
      });
      const e = voidEvent(t, saleId);
      return consumer.handle({ type: e.type, payload: e }, { client: spy });
    });
    expect(await balance(t, b)).toBe(300);
    expect(await balance(t, a)).toBe(0);
    const firstSeen = [...new Set(locks)];
    expect(firstSeen).toEqual([...firstSeen].sort());
    expect(firstSeen).toEqual([a, b]);
  });
});

describe("sweep isolation", () => {
  it("one tenant whose expiry fails does not stop the other tenants from being swept", async () => {
    const NOW = new Date("2027-06-15T12:00:00.000Z");
    const bad = await tenant({ expiryMonths: 12 });
    const good = await tenant({ expiryMonths: 12 });
    const [a, b] = [uuidv7(), uuidv7()];
    await credit(bad, a, 100, NOW);
    await credit(good, b, 100, NOW);
    // Make every ledger write of the bad tenant fail; the good tenant is untouched.
    await admin.query(
      `create function loyalty.test_fail_tenant() returns trigger language plpgsql as $$
       begin if new.tenant_id = '${bad}'::uuid then raise exception 'injected failure'; end if; return new; end $$`,
    );
    await admin.query(
      `create trigger test_fail_tenant before insert on loyalty.points_ledger
       for each row execute function loyalty.test_fail_tenant()`,
    );
    try {
      expect(await runExpirySweep({ pool: worker, now: () => NOW })).toBe(1);
      expect(await balance(good, b)).toBe(0);
      expect(await balance(bad, a)).toBe(100);
    } finally {
      await admin.query("drop trigger test_fail_tenant on loyalty.points_ledger");
      await admin.query("drop function loyalty.test_fail_tenant()");
    }
  });
});

// ---- expiry gaps ----

const expireRows = async (t: string, c: string) =>
  (
    await admin.query<{ points: string }>(
      "select points::text from loyalty.points_ledger where tenant_id = $1 and customer_id = $2 and entry_kind = 'expire' order by points",
      [t, c],
    )
  ).rows.map((r) => Number(r.points));

describe("expire entry identity", () => {
  it("a second expiry the same UTC day (sweep, then a newly lapsed lot at redeem time) is posted, not dropped", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const c = uuidv7();
    const t0 = new Date();
    await credit(t, c, 100, new Date(t0.getTime() - 3_600_000)); // lot A, lapsed
    await credit(t, c, 40, new Date(t0.getTime() + 1)); // lot B lapses right after the sweep
    await credit(t, c, 20); // never expires
    await runExpirySweep({ pool: worker, now: () => t0 });
    expect(await balance(t, c)).toBe(60);
    await new Promise((r) => setTimeout(r, 20));
    expect((await redeem(t, { customerId: c, points: 10 })).status).toBe(201);
    expect(await expireRows(t, c)).toEqual([-100, -40]);
    expect(await balance(t, c)).toBe(10);
    await runExpirySweep({ pool: worker, now: () => new Date(Date.now() + 1000) });
    expect(await expireRows(t, c)).toEqual([-100, -40]);
    expect(await balance(t, c)).toBe(10);
  });
});

describe("expired events", () => {
  it("redeem and adjust emit points.expired only for an expire row that was actually inserted", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const [r, a, ok] = [uuidv7(), uuidv7(), uuidv7()];
    for (const c of [r, a]) {
      await credit(t, c, 100, new Date("2020-01-01T00:00:00Z"));
      await credit(t, c, 20);
      // An earlier expire row of 50 already holds the id of the watermark 100 this run would post: the replay key drops it.
      await withTenantTx(worker, { tenantId: t, requestId: "seed" }, (tx) =>
        post(tx, t, [
          {
            id: uuidv7(),
            customerId: c,
            kind: "expire",
            points: -50,
            sourceType: "expiry",
            sourceId: expireSourceId(c, 100),
            occurredAt: new Date("2021-01-01T00:00:00Z"),
          },
        ]),
      );
    }
    await credit(t, ok, 100, new Date("2020-01-01T00:00:00Z"));
    await credit(t, ok, 20);
    expect((await redeem(t, { customerId: r, points: 10 })).status).toBe(201);
    const adj = await appFor(t, "manager").request("/v1/loyalty/adjustments", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
      body: JSON.stringify({ id: uuidv7(), customerId: a, points: -10, reason: "x" }),
    });
    expect(adj.status).toBe(201);
    expect(await events(t, "loyalty.points.expired")).toEqual([]);
    // a real insert still emits, with the balance after the expire row
    expect((await redeem(t, { customerId: ok, points: 10 })).status).toBe(201);
    expect(await events(t, "loyalty.points.expired")).toMatchObject([
      { customerId: ok, points: -100, balanceAfter: 20 },
    ]);
  });
});

describe("reversal beside lapsed points", () => {
  const ledger = async (t: string, c: string, kind: string) =>
    (
      await admin.query<{ points: string }>(
        "select points::text from loyalty.points_ledger where tenant_id = $1 and customer_id = $2 and entry_kind = $3 order by points",
        [t, c, kind],
      )
    ).rows.map((r) => Number(r.points));

  it("a return with another lot lapsed but unswept expires it first: ends at 0 and a later sweep keeps it there", async () => {
    const t = await tenant({ expiryMonths: 12, earnMinorPerPoint: 20 });
    const c = uuidv7();
    await credit(t, c, 100, new Date("2020-01-01T00:00:00Z")); // lot A, lapsed, unswept
    const saleId = uuidv7();
    await deliver(t, saleEvent(t, { saleId, customerId: c })); // lot B: 50 live
    expect(await balance(t, c)).toBe(150);
    await deliver(t, returnEvent(t, saleId, 1000, [{ kind: "cash", amountMinor: 1000 }]));
    expect(await ledger(t, c, "expire")).toEqual([-100]);
    expect(await ledger(t, c, "reverse_earn")).toEqual([-50]);
    expect(await balance(t, c)).toBe(0);
    await runExpirySweep(later(DAY));
    expect(await balance(t, c)).toBe(0);
  });

  it("a two-step partial return beside a lapsed lot reverses the full amount once, with no drift from earn_reversals", async () => {
    const t = await tenant({ expiryMonths: 12, earnMinorPerPoint: 10 });
    const c = uuidv7();
    await credit(t, c, 60, new Date("2020-01-01T00:00:00Z"));
    const saleId = uuidv7();
    await deliver(t, saleEvent(t, { saleId, customerId: c })); // 100 live
    await deliver(t, returnEvent(t, saleId, 500, [{ kind: "cash", amountMinor: 500 }]));
    expect(await balance(t, c)).toBe(50);
    await deliver(t, returnEvent(t, saleId, 500, [{ kind: "cash", amountMinor: 500 }]));
    expect(await balance(t, c)).toBe(0);
    expect(await ledger(t, c, "reverse_earn")).toEqual([-50, -50]);
    const nominal = await admin.query<{ n: string }>(
      "select sum(points)::text as n from loyalty.earn_reversals where tenant_id = $1 and sale_id = $2",
      [t, saleId],
    );
    expect(Number(nominal.rows[0]?.n)).toBe(100);
    await runExpirySweep(later(DAY));
    expect(await balance(t, c)).toBe(0);
  });

  it("lots with equal expires_at are ordered by entry id: a spent earlier lot is not charged to the later one", async () => {
    const t = await tenant({ expiryMonths: 12, earnMinorPerPoint: 20 });
    const c = uuidv7();
    const same = new Date("2027-03-01T09:59:00.000Z"); // the sale's own expiry: completedAt + 12 months
    await credit(t, c, 100, same); // lot A, smaller id
    const saleId = uuidv7();
    await deliver(t, saleEvent(t, { saleId, customerId: c })); // lot B: 50, same expires_at
    await withTenantTx(worker, { tenantId: t, requestId: "x" }, (tx) =>
      post(tx, t, [
        {
          id: uuidv7(),
          customerId: c,
          kind: "redeem",
          points: -100,
          sourceType: "redemption",
          sourceId: uuidv7(),
          occurredAt: new Date("2026-02-01T00:00:00Z"),
        },
      ]),
    ); // spends lot A
    await runExpirySweep({ pool: worker, now: () => new Date("2027-03-05T00:00:00Z") }); // lot B lapses
    expect(await balance(t, c)).toBe(0);
    await deliver(t, returnEvent(t, saleId, 1000, [{ kind: "cash", amountMinor: 1000 }]));
    expect(await balance(t, c)).toBe(0); // lot B is already gone: no -50 debt
  });
});

describe("currency mismatch with an online hold", () => {
  it("restores the hold and flags currency_mismatch, once: a replay neither re-restores nor re-flags", async () => {
    const t = await tenant();
    const c = uuidv7();
    await credit(t, c, 300);
    const saleId = uuidv7();
    expect((await redeem(t, { customerId: c, saleId, points: 100 })).status).toBe(201);
    expect(await balance(t, c)).toBe(200);
    const e = saleEvent(t, { saleId, customerId: c, tender: 100, currency: "USD" });
    await deliver(t, e);
    await deliver(t, e);
    expect(await balance(t, c)).toBe(300); // the sale did not use the points
    expect(await events(t, "loyalty.redemption.flagged")).toMatchObject([
      { customerId: c, saleId, flags: ["currency_mismatch"], balanceAfter: 300 },
    ]);
    const r = await admin.query(
      "select flags from loyalty.redemptions where tenant_id = $1 and sale_id = $2",
      [t, saleId],
    );
    expect(r.rows).toEqual([{ flags: ["currency_mismatch"] }]);
    const back = await admin.query(
      "select points::text from loyalty.points_ledger where tenant_id = $1 and customer_id = $2 and entry_kind = 'reverse_redeem'",
      [t, c],
    );
    expect(back.rows).toEqual([{ points: "100" }]);
    await deliver(t, voidEvent(t, saleId)); // nothing left to restore
    expect(await balance(t, c)).toBe(300);
  });
});

describe("post-hoc settlement after the sweep", () => {
  it("an offline sale completed before a lot lapsed, settled after the sweep, neither double-expires nor resurrects", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const c = uuidv7();
    await credit(t, c, 100, new Date("2026-06-01T00:00:00Z")); // lapses after the sale (completed 2026-03-01), before the sweep
    await credit(t, c, 50);
    await runExpirySweep(later(DAY)); // lot lapsed: X = 100
    expect(await balance(t, c)).toBe(50);
    await deliver(t, saleEvent(t, { saleId: uuidv7(), customerId: c, tender: 30 })); // post-hoc, asOf = completedAt
    const after = await balance(t, c);
    // No second expire row at settle time, and no points come back: the debit can only lower the balance.
    expect(await expireRows(t, c)).toEqual([-100]);
    expect(after).toBeLessThanOrEqual(50);
    await runExpirySweep(later(2 * DAY));
    expect(await expireRows(t, c)).toEqual([-100]);
    expect(await balance(t, c)).toBe(after);
    expect(await events(t, "loyalty.points.expired")).toHaveLength(1);
  });

  it("flags an overdraw that comes from points already lapsed at the sale time", async () => {
    const t = await tenant({ expiryMonths: 12 });
    const c = uuidv7();
    await credit(t, c, 100, new Date("2026-01-01T00:00:00Z")); // lapsed before the sale (completed 2026-03-01), never swept
    const saleId = uuidv7();
    await deliver(t, saleEvent(t, { saleId, customerId: c, tender: 80 }));
    expect(await expireRows(t, c)).toEqual([-100]);
    expect(await balance(t, c)).toBe(-80);
    const r = await admin.query<{ flags: string[] }>(
      "select flags from loyalty.redemptions where tenant_id = $1 and sale_id = $2",
      [t, saleId],
    );
    expect(r.rows[0]?.flags).toContain("insufficient_balance");
  });
});
