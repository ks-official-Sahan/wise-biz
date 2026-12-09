/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/restrict-template-expressions, @typescript-eslint/restrict-plus-operands -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { flaggedQuery, ledgerPageQuery } from "../src/application/queries.ts";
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

function appFor(tenantId: string, role: string) {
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
      branchScope: "all",
      permissionsVersion: 1,
    });
    c.set("logger", { info: () => undefined } as never);
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  loyalty.routes(app, { pool, clock: { now: () => Date.now() }, ids: { uuidv7 } });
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
