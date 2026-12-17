/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/restrict-template-expressions, @typescript-eslint/restrict-plus-operands -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware, openEntitlements } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { flaggedQuery, leaderboardSql, ledgerPageQuery } from "../src/application/queries.ts";
import { createLoyaltyModule } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
const USER = uuidv7();

const loyalty = createLoyaltyModule();
const catalog = createCatalog(loyalty.permissions);
const matrix = matrixFromRows(catalog, [
  ...(["read", "write", "redeem", "adjust"] as const).map((p) => ({
    role: "manager",
    permission: `loyalty:${p}` as const,
  })),
  { role: "reader", permission: "loyalty:read" as const },
  { role: "nobody", permission: "loyalty:redeem" as const },
]);

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "loyalty", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  pool = createPool(db.url("app"), { max: 8 });
  admin = createPool(db.url("admin"));
});
afterAll(async () => {
  await Promise.all([pool.end(), admin.end()]);
  await db.drop();
});

const planHas = new Set<string>(["loyalty"]);

function appFor(tenantId: string, role: string, branchScope: "all" | string[] = "all") {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (res) => {
      if (!res.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-loyalty-http");
    c.set("auth", {
      kind: "user",
      userId: USER,
      sessionId: "01900000-0000-7000-8000-0000000000aa",
      tenantId,
      roles: [role],
      branchScope,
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
    // The real port lives in billing; loyalty only needs the contract.
    entitlements: {
      ...openEntitlements,
      isEnabled: (_t, key) => Promise.resolve(planHas.has(key)),
    },
  });
  app.onError((err, c) => {
    const problem = toProblem(err, "req-loyalty-http");
    return c.json(problem, problem.status as 404);
  });
  return app;
}

async function call(
  t: string,
  role: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await appFor(t, role).request(`/v1/loyalty${path}`, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text), res };
}
const mgr = (t: string, method: string, path: string, body?: unknown, h?: Record<string, string>) =>
  call(t, "manager", method, path, body, h);

const SETTINGS = {
  enabled: true,
  currency: "LKR",
  earnMinorPerPoint: 100,
  pointValueMinor: 1,
  expiryMonths: null,
  offlineCapBps: 5000,
  offlineCapMaxMinor: null,
  pendingTtlMinutes: 60,
};
const adjust = (t: string, customerId: string, points: number, id = uuidv7()) =>
  mgr(t, "POST", "/adjustments", { id, customerId, points, reason: "goodwill" });

describe("plan gate (entitlement: loyalty)", () => {
  afterEach(() => {
    planHas.add("loyalty");
  });

  it("every loyalty mutation is 402 ENTITLEMENT_REQUIRED when the plan lacks loyalty, before validation", async () => {
    planHas.delete("loyalty");
    const t = uuidv7();
    const c = uuidv7();
    const cases: [string, string][] = [
      ["POST", "/redemptions"],
      ["POST", `/redemptions/${c}/resolve`],
      ["POST", "/adjustments"],
      ["PUT", "/settings"],
      ["POST", "/tiers"],
      ["PATCH", `/tiers/${c}`],
      ["POST", "/rewards"],
      ["PATCH", `/rewards/${c}`],
      ["POST", "/earn-rules"],
      ["PATCH", `/earn-rules/${c}`],
    ];
    for (const [m, p] of cases) {
      const r = await mgr(t, m, p, { nonsense: true });
      expect(r.status, `${m} ${p}`).toBe(402);
      expect(r.body.code).toBe("ENTITLEMENT_REQUIRED");
    }
  });

  it("reads stay open when the plan lacks loyalty, so history survives a downgrade", async () => {
    planHas.delete("loyalty");
    expect((await mgr(uuidv7(), "GET", "/tiers")).status).toBe(200);
  });

  it("the same mutation succeeds once the plan has loyalty", async () => {
    const t = uuidv7();
    planHas.delete("loyalty");
    expect((await mgr(t, "POST", "/adjustments", {})).status).toBe(402);
    planHas.add("loyalty");
    const c = uuidv7();
    expect((await adjust(t, c, 5)).status).toBe(201);
  });
});

describe("authorization and tenant isolation", () => {
  it("a caller without the permission gets 404 on every route, before validation", async () => {
    const t = uuidv7();
    const c = uuidv7();
    const cases: [string, string, unknown?][] = [
      ["GET", `/accounts/${c}`],
      ["GET", `/accounts/${c}/ledger`],
      ["GET", "/redemptions?flagged=true"],
      ["POST", "/adjustments", { nonsense: true }],
      ["GET", "/settings"],
      ["PUT", "/settings", { nonsense: true }],
      ["GET", "/tiers"],
      ["POST", "/tiers", { nonsense: true }],
      ["PATCH", `/tiers/${c}`, {}],
      ["GET", "/rewards"],
      ["POST", "/rewards", { nonsense: true }],
      ["PATCH", `/rewards/${c}`, {}],
      ["GET", "/earn-rules"],
      ["POST", "/earn-rules", { nonsense: true }],
      ["PATCH", `/earn-rules/${c}`, {}],
    ];
    for (const [m, p, b] of cases) {
      expect((await call(t, "nobody", m, p, b)).status, `${m} ${p}`).toBe(404);
    }
    // read-only role: reads pass, writes are 404
    expect((await call(t, "reader", "GET", "/tiers")).status).toBe(200);
    expect((await call(t, "reader", "POST", "/tiers", { name: "x" })).status).toBe(404);
    expect((await call(t, "reader", "POST", "/adjustments", {})).status).toBe(404);
  });

  it("another tenant sees no account, ledger, tiers, rewards or settings of this one", async () => {
    const A = uuidv7();
    const B = uuidv7();
    const c = uuidv7();
    await mgr(A, "PUT", "/settings", SETTINGS, { "if-match": "0" });
    await mgr(A, "POST", "/rewards", {
      name: "Coffee",
      costPoints: 100,
      valueMinor: 500,
      currency: "LKR",
    });
    expect((await adjust(A, c, 40)).status).toBe(201);

    const own = await mgr(A, "GET", `/accounts/${c}`);
    expect(own.body).toMatchObject({ balance: 40, status: "active" });
    const other = await mgr(B, "GET", `/accounts/${c}`);
    expect(other.status).toBe(200);
    expect(other.body).toMatchObject({ balance: 0, lifetimeEarned: 0, tierId: null, version: 0 });
    expect((await mgr(B, "GET", `/accounts/${c}/ledger`)).body.items).toEqual([]);
    expect((await mgr(B, "GET", "/tiers")).body.items).toEqual([]);
    expect((await mgr(B, "GET", "/rewards")).body.items).toEqual([]);
    expect((await mgr(B, "GET", "/settings")).body.version).toBe(0);
  });
});

describe("settings", () => {
  it("an integer beyond int4 or an absurd pending ttl is 422, never 500", async () => {
    const t = uuidv7();
    for (const bad of [
      { earnMinorPerPoint: 2_147_483_648 },
      { pointValueMinor: 2_147_483_648 },
      { pendingTtlMinutes: 2_147_483_647 },
    ])
      expect(
        (await mgr(t, "PUT", "/settings", { ...SETTINGS, ...bad }, { "if-match": '"0"' })).status,
      ).toBe(422);
    const tier = await mgr(t, "POST", "/tiers", {
      id: uuidv7(),
      name: "X",
      rank: 2_147_483_648,
      minLifetimePoints: 0,
      multiplierBps: 10_000,
    });
    expect(tier.status).toBe(422);
  });

  it("If-Match is the version: required, 0 creates, stale is 412; first write seeds tier Member", async () => {
    const t = uuidv7();
    const g0 = await mgr(t, "GET", "/settings");
    expect(g0.body).toMatchObject({ version: 0, enabled: false });
    expect(g0.res.headers.get("etag")).toBe('"0"');

    expect((await mgr(t, "PUT", "/settings", SETTINGS)).status).toBe(422);
    const first = await mgr(t, "PUT", "/settings", SETTINGS, { "if-match": '"0"' });
    expect(first.status).toBe(200);
    expect(first.body.version).toBe(1);
    expect((await mgr(t, "PUT", "/settings", SETTINGS, { "if-match": "0" })).status).toBe(412);

    const tiers = await mgr(t, "GET", "/tiers");
    expect(tiers.body.items).toEqual([
      expect.objectContaining({
        name: "Member",
        rank: 0,
        minLifetimePoints: 0,
        multiplierBps: 10000,
      }),
    ]);

    const second = await mgr(
      t,
      "PUT",
      "/settings",
      { ...SETTINGS, earnMinorPerPoint: 50 },
      { "if-match": "1" },
    );
    expect(second.body).toMatchObject({ version: 2, earnMinorPerPoint: 50 });
    expect((await mgr(t, "PUT", "/settings", SETTINGS, { "if-match": "1" })).status).toBe(412);
    expect((await mgr(t, "GET", "/settings")).body).toMatchObject({
      version: 2,
      earnMinorPerPoint: 50,
    });
    // each successful write emits one settings event: strict payload, no earn rate or expiry, no extra keys
    const evs = await admin.query<{ data: Record<string, unknown>; key: string }>(
      "select payload->'data' as data, key from infra.outbox where tenant_id = $1 and type = 'loyalty.settings.updated' order by id",
      [t],
    );
    expect(evs.rows.map((r) => r.data)).toEqual([
      {
        enabled: true,
        currency: "LKR",
        pointValueMinor: 1,
        offlineCapBps: 5000,
        offlineCapMaxMinor: null,
        pendingTtlMinutes: 60,
        version: 1,
      },
      {
        enabled: true,
        currency: "LKR",
        pointValueMinor: 1,
        offlineCapBps: 5000,
        offlineCapMaxMinor: null,
        pendingTtlMinutes: 60,
        version: 2,
      },
    ]);
    expect(evs.rows[0]?.key).toBe(`${t}:settings`);
    // still one tier: the seed runs once
    expect((await mgr(t, "GET", "/tiers")).body.items).toHaveLength(1);
  });
});

describe("adjustments", () => {
  it("credits, is audited with its reason, replays by id, and never overdraws", async () => {
    const t = uuidv7();
    const c = uuidv7();
    const id = uuidv7();
    const first = await adjust(t, c, 50, id);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ adjustmentId: id, points: 50, balanceAfter: 50 });

    const replay = await adjust(t, c, 50, id);
    expect(replay.status).toBe(200);
    expect(replay.body.balanceAfter).toBe(50);
    expect((await adjust(t, c, 60, id)).status).toBe(409);

    const debit = await adjust(t, c, -20);
    expect(debit.body.balanceAfter).toBe(30);
    const over = await adjust(t, c, -31);
    expect(over.status).toBe(409);
    expect(over.body.code ?? over.body.type).toMatch(/INSUFFICIENT_POINTS|insufficient/i);

    const bad = await mgr(t, "POST", "/adjustments", {
      id: uuidv7(),
      customerId: c,
      points: 5,
      reason: "  ",
    });
    expect(bad.status).toBe(422);
    const zero = await mgr(t, "POST", "/adjustments", {
      id: uuidv7(),
      customerId: c,
      points: 0,
      reason: "x",
    });
    expect(zero.status).toBe(422);

    const audit = await admin.query<{ action: string; reason: string | null }>(
      "select action, reason from audit.audit_log where tenant_id = $1 and entity_id = $2 order by at, id",
      [t, id],
    );
    expect(audit.rows).toEqual([
      { action: "loyalty.points.adjusted", reason: "goodwill" },
      { action: "loyalty.adjustment.replayed", reason: null },
    ]);
    const ev = await admin.query(
      "select 1 from infra.outbox where tenant_id = $1 and type = 'loyalty.points.adjusted'",
      [t],
    );
    expect(ev.rowCount).toBe(2);

    // balance equals the ledger sum
    const led = await mgr(t, "GET", `/accounts/${c}/ledger`);
    const sum = led.body.items.reduce((s: number, e: any) => s + e.points, 0);
    expect(sum).toBe(30);
    expect((await mgr(t, "GET", `/accounts/${c}`)).body.balance).toBe(sum);
  });
});

describe("ledger statement", () => {
  it("pages newest first by keyset without gaps or repeats; a forged cursor is 422", async () => {
    const t = uuidv7();
    const c = uuidv7();
    for (let i = 1; i <= 5; i++) await adjust(t, c, i);
    const seen: number[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const r: any = await mgr(
        t,
        "GET",
        `/accounts/${c}/ledger?limit=2${after === null ? "" : `&after=${after}`}`,
      );
      expect(r.status).toBe(200);
      seen.push(...r.body.items.map((e: any) => e.points));
      after = r.body.nextCursor;
      pages++;
    } while (after !== null);
    expect(pages).toBe(3);
    expect(seen).toEqual([5, 4, 3, 2, 1]);
    expect((await mgr(t, "GET", `/accounts/${c}/ledger?after=garbage`)).status).toBe(422);
    const forged = Buffer.from(`'; drop table x;--|${uuidv7()}`).toString("base64url");
    expect((await mgr(t, "GET", `/accounts/${c}/ledger?after=${forged}`)).status).toBe(422);
    expect((await mgr(t, "GET", `/accounts/${c}/ledger?limit=0`)).status).toBe(422);
  });

  it("the statement and the exception queue are served by their indexes, with no sort", async () => {
    const t = uuidv7();
    const c = uuidv7();
    for (let i = 1; i <= 3; i++) await adjust(t, c, i);
    await admin.query("analyze loyalty.points_ledger");
    const plan = (text: string, params: unknown[]) =>
      withTenantTx(pool, { tenantId: t, requestId: "explain" }, async (tx) => {
        await tx.query("set local enable_seqscan = off");
        const r = await tx.query<{ "QUERY PLAN": string }>(`explain ${text}`, params);
        return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
      });
    const first = ledgerPageQuery(t, c, { limit: 2 });
    const page1: any = await mgr(t, "GET", `/accounts/${c}/ledger?limit=2`);
    const second = ledgerPageQuery(t, c, { limit: 2, after: page1.body.nextCursor });
    for (const q of [first, second]) {
      const p = await plan(q.text, q.params);
      expect(p).toContain("points_ledger_customer_idx");
      expect(p).not.toMatch(/\bSort\b/);
    }
    const flagged = flaggedQuery(t, { limit: 10 });
    const fp = await plan(flagged.text, flagged.params);
    expect(fp).toContain("redemptions_flagged_idx");
    expect(fp).not.toMatch(/\bSort\b/);
  });
});

describe("flagged redemptions", () => {
  it("lists unresolved flagged redemptions only, newest first, paged", async () => {
    const t = uuidv7();
    const c = uuidv7();
    const ins = (flags: string[], resolved: boolean) => {
      const id = uuidv7();
      return admin
        .query(
          `insert into loyalty.redemptions (tenant_id, id, sale_id, customer_id, points, value_minor, currency, mode, flags, resolved_at)
           values ($1, $2, $3, $4, 10, 10, 'LKR', 'settled_post_hoc', $5, $6)`,
          [t, id, uuidv7(), c, flags, resolved ? new Date() : null],
        )
        .then(() => id);
    };
    const a = await ins(["over_cap"], false);
    await ins([], false);
    await ins(["insufficient_balance"], true);
    const b = await ins(["insufficient_balance", "over_cap"], false);
    const p1: any = await mgr(t, "GET", "/redemptions?flagged=true&limit=1");
    expect(p1.body.items.map((i: any) => i.id)).toEqual([b]);
    expect(p1.body.items[0]).toMatchObject({
      mode: "settled_post_hoc",
      flags: ["insufficient_balance", "over_cap"],
      resolvedAt: null,
    });
    const p2: any = await mgr(
      t,
      "GET",
      `/redemptions?flagged=true&limit=1&after=${p1.body.nextCursor}`,
    );
    expect(p2.body.items.map((i: any) => i.id)).toEqual([a]);
    expect(p2.body.nextCursor).toBeNull();
    expect((await mgr(t, "GET", "/redemptions")).status).toBe(422);
  });
});

describe("tiers and rewards", () => {
  it("tiers: create, change, duplicate rank conflicts, unknown id is 404", async () => {
    const t = uuidv7();
    const gold = await mgr(t, "POST", "/tiers", {
      name: "Gold",
      rank: 2,
      minLifetimePoints: 1000,
      multiplierBps: 15000,
    });
    expect(gold.status).toBe(201);
    expect(
      (
        await mgr(t, "POST", "/tiers", {
          name: "Dup",
          rank: 2,
          minLifetimePoints: 5,
          multiplierBps: 10000,
        })
      ).status,
    ).toBe(409);
    const patched = await mgr(t, "PATCH", `/tiers/${gold.body.id}`, { multiplierBps: 20000 });
    expect(patched.body).toMatchObject({ name: "Gold", multiplierBps: 20000, rank: 2 });
    expect((await mgr(t, "PATCH", `/tiers/${uuidv7()}`, { name: "x" })).status).toBe(404);
    expect((await mgr(t, "PATCH", `/tiers/${gold.body.id}`, {})).status).toBe(422);
    expect((await mgr(t, "GET", "/tiers")).body.items.map((i: any) => i.name)).toEqual(["Gold"]);
  });

  it("rewards: create, If-Match on change (412 when stale, 404 when unknown), deactivate", async () => {
    const t = uuidv7();
    const r = await mgr(t, "POST", "/rewards", {
      name: "Coffee",
      costPoints: 100,
      valueMinor: 500,
      currency: "LKR",
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ active: true, version: 1 });
    const path = `/rewards/${r.body.id}`;
    expect((await mgr(t, "PATCH", path, { active: false })).status).toBe(422); // no If-Match
    const off = await mgr(t, "PATCH", path, { active: false }, { "if-match": "1" });
    expect(off.body).toMatchObject({ active: false, version: 2 });
    expect((await mgr(t, "PATCH", path, { name: "Latte" }, { "if-match": "1" })).status).toBe(412);
    expect(
      (await mgr(t, "PATCH", `/rewards/${uuidv7()}`, { name: "x" }, { "if-match": "1" })).status,
    ).toBe(404);
    expect((await mgr(t, "GET", "/rewards")).body.items).toEqual([
      expect.objectContaining({
        name: "Coffee",
        costPoints: 100,
        valueMinor: 500,
        active: false,
        version: 2,
      }),
    ]);
  });
});

describe("earn rules", () => {
  const rule = (o: Record<string, unknown> = {}) => ({
    kind: "category",
    targetId: uuidv7(),
    multiplierBps: 20_000,
    ...o,
  });

  it("create, list, change with If-Match, deactivate; audited, one event per change with ids only", async () => {
    const t = uuidv7();
    const target = uuidv7();
    const made = await mgr(t, "POST", "/earn-rules", rule({ targetId: target }));
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      kind: "category",
      targetId: target,
      multiplierBps: 20_000,
      startsAt: null,
      endsAt: null,
      active: true,
      version: 1,
    });
    const path = `/earn-rules/${made.body.id}`;
    expect((await mgr(t, "PATCH", path, { multiplierBps: 30_000 })).status).toBe(422); // no If-Match
    const up = await mgr(t, "PATCH", path, { multiplierBps: 30_000 }, { "if-match": "1" });
    expect(up.body).toMatchObject({ multiplierBps: 30_000, version: 2 });
    expect((await mgr(t, "PATCH", path, { active: false }, { "if-match": "1" })).status).toBe(412);
    const off = await mgr(t, "PATCH", path, { active: false }, { "if-match": "2" });
    expect(off.body).toMatchObject({ active: false, version: 3 });
    expect(
      (await mgr(t, "PATCH", `/earn-rules/${uuidv7()}`, { active: false }, { "if-match": "1" }))
        .status,
    ).toBe(404);
    expect((await mgr(t, "GET", "/earn-rules")).body.items).toEqual([
      expect.objectContaining({ id: made.body.id, active: false, version: 3 }),
    ]);
    expect((await call(t, "reader", "GET", "/earn-rules")).status).toBe(200);

    const audit = await admin.query<{ action: string }>(
      "select action from audit.audit_log where tenant_id = $1 and entity_id = $2 order by at, id",
      [t, made.body.id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      "loyalty.earn_rule.created",
      "loyalty.earn_rule.updated",
      "loyalty.earn_rule.updated",
    ]);
    const ev = await admin.query<{ data: Record<string, unknown> }>(
      "select payload->'data' as data from infra.outbox where tenant_id = $1 and type = 'loyalty.earn_rule.changed' order by id",
      [t],
    );
    expect(ev.rows.map((r) => r.data)).toEqual([
      { ruleId: made.body.id, kind: "category", targetId: target, active: true, version: 1 },
      { ruleId: made.body.id, kind: "category", targetId: target, active: true, version: 2 },
      { ruleId: made.body.id, kind: "category", targetId: target, active: false, version: 3 },
    ]);
  });

  it("is idempotent by Idempotency-Key: the replay writes nothing more", async () => {
    const t = uuidv7();
    const h = { "idempotency-key": `k-${uuidv7()}` };
    const body = rule();
    const a = await mgr(t, "POST", "/earn-rules", body, h);
    const b = await mgr(t, "POST", "/earn-rules", body, h);
    expect(a.status).toBe(201);
    expect(b.body).toEqual(a.body);
    expect((await mgr(t, "GET", "/earn-rules")).body.items).toHaveLength(1);
    const n = await admin.query<{ n: string }>(
      "select count(*)::text n from infra.outbox where tenant_id = $1 and type = 'loyalty.earn_rule.changed'",
      [t],
    );
    expect(n.rows[0]?.n).toBe("1");
  });

  it("validates: multiplier 10000..100000, window order, kind, unknown fields; 422 never 500", async () => {
    const t = uuidv7();
    for (const bad of [
      { multiplierBps: 9_999 },
      { multiplierBps: 100_001 },
      { multiplierBps: 15_000.5 },
      { kind: "brand" },
      { targetId: "nope" },
      { startsAt: "2026-03-02T00:00:00Z", endsAt: "2026-03-01T00:00:00Z" },
      { startsAt: "2026-03-01T00:00:00Z", endsAt: "2026-03-01T00:00:00Z" },
    ])
      expect((await mgr(t, "POST", "/earn-rules", rule(bad))).status, JSON.stringify(bad)).toBe(
        422,
      );
    const ok = await mgr(
      t,
      "POST",
      "/earn-rules",
      rule({ startsAt: "2026-03-01T00:00:00Z", endsAt: "2026-04-01T00:00:00Z" }),
    );
    expect(ok.status).toBe(201);
    // a patch that leaves the stored window inverted is rejected by the database check: 422
    const bad = await mgr(
      t,
      "PATCH",
      `/earn-rules/${ok.body.id}`,
      { endsAt: "2026-02-01T00:00:00Z" },
      { "if-match": "1" },
    );
    expect(bad.status).toBe(422);
    expect(
      (await mgr(t, "PATCH", `/earn-rules/${ok.body.id}`, {}, { "if-match": "1" })).status,
    ).toBe(422);
  });

  it("one active rule per target: a second is 409 until the first is deactivated", async () => {
    const t = uuidv7();
    const target = uuidv7();
    const first = await mgr(t, "POST", "/earn-rules", rule({ targetId: target }));
    expect((await mgr(t, "POST", "/earn-rules", rule({ targetId: target }))).status).toBe(409);
    // same target, other kind is a different rule
    expect(
      (await mgr(t, "POST", "/earn-rules", rule({ targetId: target, kind: "promotion" }))).status,
    ).toBe(201);
    await mgr(t, "PATCH", `/earn-rules/${first.body.id}`, { active: false }, { "if-match": "1" });
    const again = await mgr(t, "POST", "/earn-rules", rule({ targetId: target }));
    expect(again.status).toBe(201);
    // reactivating the old one now collides
    expect(
      (await mgr(t, "PATCH", `/earn-rules/${first.body.id}`, { active: true }, { "if-match": "2" }))
        .status,
    ).toBe(409);
  });

  it("another tenant sees none of this tenant's rules and cannot patch them", async () => {
    const A = uuidv7();
    const B = uuidv7();
    const made = await mgr(A, "POST", "/earn-rules", rule());
    expect((await mgr(B, "GET", "/earn-rules")).body.items).toEqual([]);
    expect(
      (await mgr(B, "PATCH", `/earn-rules/${made.body.id}`, { active: false }, { "if-match": "1" }))
        .status,
    ).toBe(404);
  });
});

describe("operator leaderboard", () => {
  const BR = uuidv7();
  const seed = async (
    t: string,
    op: string,
    kind: "sale" | "void",
    points: number,
    month = "2026-03-01",
    branch = BR,
  ) =>
    admin.query(
      `insert into loyalty.operator_activity (tenant_id, id, operator_id, branch_id, kind, sale_id, net_minor, line_count, points, occurred_at, month)
       values ($1, $2, $3, $4, $5, $6, 0, 1, $7, $8::date, $8::date)`,
      [t, uuidv7(), op, branch, kind, uuidv7(), points, month],
    );
  const enable = (t: string, extra: object = {}) =>
    mgr(
      t,
      "PUT",
      "/settings",
      { ...SETTINGS, operatorPointsEnabled: true, ...extra },
      { "if-match": '"0"' },
    );
  const board = (t: string, q = `branchId=${BR}&month=2026-03`, role = "reader") =>
    call(t, role, "GET", `/operators/leaderboard?${q}`);

  it("settings round-trip the operator fields; defaults keep it off", async () => {
    const t = uuidv7();
    expect((await mgr(t, "GET", "/settings")).body).toMatchObject({
      operatorPointsEnabled: false,
      operatorMinorPerPoint: 100,
    });
    const put = await enable(t, {
      operatorMinorPerPoint: 50,
      upsellLineThreshold: 4,
      upsellBonusPoints: 2,
      lowVoidBonusPoints: 9,
      lowVoidMaxBps: 300,
    });
    expect(put.status).toBe(200);
    expect((await mgr(t, "GET", "/settings")).body).toMatchObject({
      operatorPointsEnabled: true,
      operatorMinorPerPoint: 50,
      upsellLineThreshold: 4,
      upsellBonusPoints: 2,
      lowVoidBonusPoints: 9,
      lowVoidMaxBps: 300,
    });
    for (const bad of [
      { operatorMinorPerPoint: 0 },
      { upsellBonusPoints: -1 },
      { lowVoidMaxBps: 10_001 },
    ])
      expect(
        (await mgr(t, "PUT", "/settings", { ...SETTINGS, ...bad }, { "if-match": '"1"' })).status,
      ).toBe(422);
  });

  it("ranks by points with the low-void bonus; ties share a rank; points only", async () => {
    const t = uuidv7();
    await enable(t, { lowVoidBonusPoints: 20, lowVoidMaxBps: 1000 });
    const [a, b, c, d] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()].sort() as unknown as [
      string,
      string,
      string,
      string,
    ];
    await seed(t, a, "sale", 30);
    await seed(t, a, "sale", 30);
    await seed(t, a, "void", 0); // 1/2 voids: no bonus -> 60
    await seed(t, b, "sale", 50); // bonus -> 70
    await seed(t, c, "sale", 70); // bonus -> 90... use another month row to prove isolation below
    await seed(t, d, "sale", 50, "2026-04-01"); // other month: excluded
    await seed(t, d, "sale", 5, "2026-03-01", uuidv7()); // other branch: excluded
    const r = await board(t);
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([
      { operatorId: c, points: 90, rank: 1 },
      { operatorId: b, points: 70, rank: 2 },
      { operatorId: a, points: 60, rank: 3 },
    ]);
    expect(JSON.stringify(r.body)).not.toMatch(/void|net|sales/i);
    await seed(t, d, "sale", 50); // d: 50+20 = 70 ties with b
    const r2 = await board(t);
    expect(r2.body.items.map((x: any) => x.rank)).toEqual([1, 2, 2, 4]);
  });

  it("disabled tenant gets an empty board", async () => {
    const t = uuidv7();
    await seed(t, uuidv7(), "sale", 10);
    expect((await board(t)).body.items).toEqual([]);
  });

  it("404 without loyalty:read or outside the branch scope; 422 on a bad month or branch", async () => {
    const t = uuidv7();
    await enable(t);
    expect((await board(t, `branchId=${BR}&month=2026-03`, "nobody")).status).toBe(404);
    const scoped = await appFor(t, "reader", [uuidv7()]).request(
      `/v1/loyalty/operators/leaderboard?branchId=${BR}&month=2026-03`,
    );
    expect(scoped.status).toBe(404);
    for (const q of [
      `branchId=${BR}&month=2026-13`,
      `branchId=${BR}&month=2026-3`,
      `branchId=${BR}`,
      `branchId=x&month=2026-03`,
    ])
      expect((await board(t, q)).status).toBe(422);
  });

  it("another tenant sees nothing", async () => {
    const a = uuidv7();
    const b = uuidv7();
    await enable(a);
    await enable(b);
    await seed(a, uuidv7(), "sale", 10);
    expect((await board(b)).body.items).toEqual([]);
  });

  it("the aggregate uses operator_activity_board_idx", async () => {
    const t = uuidv7();
    await seed(t, uuidv7(), "sale", 10);
    await admin.query("analyze loyalty.operator_activity");
    const plan = await withTenantTx(pool, { tenantId: t, requestId: "explain" }, async (tx) => {
      await tx.query("set local enable_seqscan = off");
      const r = await tx.query<{ "QUERY PLAN": string }>(`explain ${leaderboardSql}`, [
        t,
        BR,
        "2026-03-01",
      ]);
      return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("operator_activity_board_idx");
  });
});
