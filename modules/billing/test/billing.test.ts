import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { generateKeyPair, toBase64url } from "@wise-biz/crypto";
import { createPool, findTablesWithoutRls, migrate, withTenantTx } from "@wise-biz/db";
import { FEATURE_KEYS, verifyToken } from "@wise-biz/entitlements";
import { toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createBillingUsageConsumer } from "../src/consumer.ts";
import { createEntitlementStore } from "../src/entitlement-store.ts";
import { createBillingModule, createTokenIssuer } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");
const billingSrc = join(root, "billing", "migrations");
const GROWTH = "01a27a53-b485-7363-8b2b-f12dcf61b0ec";
const ENTERPRISE = "01a27a53-b485-7364-afa9-1cbd6b7539c9";
const DAY = 86_400_000;

let db: Awaited<ReturnType<typeof testDatabase>>;
let app: pg.Pool;
let migrator: pg.Pool;
let tmp: string;
const clock = { now: () => Date.now() };

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "billing-"));
  const dir = join(tmp, "migrations");
  await mkdir(dir);
  // Billing 0001 only: tenants exist BEFORE the backfill migration runs, as in production.
  await copyFile(join(billingSrc, "0001_init.sql"), join(dir, "0001_init.sql"));
  db = await testDatabase();
  const tenancyDir = join(root, "tenancy", "migrations");
  await migrate(db.url("migrator"), [
    { module: "tenancy", dir: tenancyDir },
    { module: "billing", dir },
  ]);
  app = createPool(db.url("app"));
  migrator = createPool(db.url("migrator"));
}, 120_000);

afterAll(async () => {
  await Promise.all([app.end(), migrator.end()]);
  await db.drop();
  await rm(tmp, { recursive: true, force: true });
});

async function newTenant(): Promise<string> {
  const id = uuidv7();
  await withTenantTx(app, { tenantId: id, requestId: "t" }, (tx) =>
    tx.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'T')", [id]),
  );
  return id;
}
const q = <T extends object>(tenantId: string, sql: string, args: unknown[] = []) =>
  withTenantTx(
    app,
    { tenantId, requestId: "t" },
    async (tx) => (await tx.query<T>(sql, args)).rows,
  );

describe("backfill 0002", () => {
  const existing: string[] = [];
  it("puts every existing tenant on Growth with a 90-day grant for what Growth lacks, once", async () => {
    existing.push(await newTenant(), await newTenant());
    const dir = join(tmp, "migrations");
    await copyFile(
      join(billingSrc, "0002_backfill_growth.sql"),
      join(dir, "0002_backfill_growth.sql"),
    );
    const tenancyDir = join(root, "tenancy", "migrations");
    const run = () =>
      migrate(db.url("migrator"), [
        { module: "tenancy", dir: tenancyDir },
        { module: "billing", dir },
      ]);
    await run();
    await run(); // second run: migrations are tracked, nothing applies twice

    for (const t of existing) {
      const [sub] = await q<{ plan_id: string; status: string }>(
        t,
        "select plan_id, status from billing.subscriptions",
      );
      expect(sub).toMatchObject({ plan_id: GROWTH, status: "active" });
      const grants = await q<{ key: string; unlimited: boolean; ends_at: Date; starts_at: Date }>(
        t,
        "select key, unlimited, starts_at, ends_at from billing.entitlement_grants",
      );
      expect(new Set(grants.map((g) => g.key)).size).toBe(grants.length);
      // Effective result: every feature key is usable (flag on, limit unlimited or at least Growth's) the day after.
      const store = createEntitlementStore({ pool: app, clock });
      const { resolved } = await store.summary(t);
      for (const k of FEATURE_KEYS) expect(resolved.features.get(k)?.enabled, k).toBe(true);
      expect(resolved.features.get("terminals.max")?.limit).toBe("unlimited");
      expect(resolved.features.get("loyalty")?.enabled).toBe(true);
      const g = grants[0];
      expect(g).toBeDefined();
      expect(((g?.ends_at.getTime() ?? 0) - (g?.starts_at.getTime() ?? 0)) / DAY).toBeCloseTo(
        90,
        5,
      );
    }
  });

  it("the grants lapse after 90 days: Growth features stay, the rest turn off", async () => {
    const t = existing[0] ?? "";
    const store = createEntitlementStore({
      pool: app,
      clock: { now: () => Date.now() + 91 * DAY },
    });
    const { resolved } = await store.summary(t);
    expect(resolved.features.get("loyalty")?.enabled).toBe(true);
    expect(resolved.features.get("sso")?.enabled ?? false).toBe(false);
    expect(resolved.features.get("terminals.max")?.limit).toBe(20);
  });
});

describe("entitlement store", () => {
  it("a tenant without a subscription is treated as Trial (has loyalty)", async () => {
    const t = await newTenant();
    const store = createEntitlementStore({ pool: app, clock });
    expect(await store.isEnabled(t, "loyalty")).toBe(true);
    expect(await store.isEnabled(t, "sso")).toBe(false);
  });

  it("caches per tenant until invalidated; a newer version survives a stale event", async () => {
    const t = await newTenant();
    const store = createEntitlementStore({ pool: app, clock, ttlMs: 60_000 });
    expect(await store.isEnabled(t, "sso")).toBe(false);
    const c = await migrator.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [t]);
      await c.query(
        `insert into billing.subscriptions (tenant_id, id, plan_id, status) values ($1, $2, $3, 'active')`,
        [t, uuidv7(), GROWTH],
      );
      await c.query(
        `insert into billing.entitlement_grants (tenant_id, id, key, source, reason) values ($1, $2, 'sso', 'manual', 'test')`,
        [t, uuidv7()],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    expect(await store.isEnabled(t, "sso")).toBe(false); // cached
    store.invalidate(t, 0); // stale event: version 0 is not newer than what we hold
    expect(await store.isEnabled(t, "sso")).toBe(false);
    store.invalidate(t, 99);
    expect(await store.isEnabled(t, "sso")).toBe(true); // reloaded; grant bumped the version via trigger
    const { inputs } = await store.summary(t);
    expect(inputs.version).toBeGreaterThan(1);
  });
});

describe("token issuer", () => {
  it("mints per call with no cache: a change is in the very next token; features and keys are signed", async () => {
    const kp = generateKeyPair();
    const pub = toBase64url(kp.publicKey);
    const issuer = createTokenIssuer({
      pool: app,
      clock,
      signer: { kid: "k1", secretKey: kp.secretKey },
      publicKey: pub,
      extraPublicKeys: { k0: "old-public-key" },
    });
    const t = await newTenant();
    const a = await issuer.issue(t);
    const va = verifyToken(a.token, issuer.publicKeys, t);
    expect(va.ok && va.claims.feat.loyalty?.on).toBe(true);
    expect(va.ok && va.claims.keys).toEqual({ k0: "old-public-key", k1: pub });
    expect(verifyToken(a.token, issuer.publicKeys, await newTenant()).ok).toBe(false);
    const c = await migrator.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [t]);
      await c.query(
        `insert into billing.subscriptions (tenant_id, id, plan_id, status) values ($1, $2, $3, 'suspended')`,
        [t, uuidv7(), GROWTH],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    const b = await issuer.issue(t);
    const vb = verifyToken(b.token, issuer.publicKeys, t);
    expect(vb.ok && vb.claims.state).toBe("suspended");
    expect(b.version).toBeGreaterThan(a.version);
  });
});

describe("future keys", () => {
  it("the enterprise plan resolves the not-yet-built keys on; Growth resolves them off; nothing enforces them", async () => {
    const future = ["insights.ai", "mcp.store", "integrations.accounting", "api.public", "sso"];
    const ent = await newTenant();
    const grow = await newTenant();
    const c = await migrator.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [ent]);
      await c.query(
        `insert into billing.subscriptions (tenant_id, id, plan_id, status) values ($1, $2, $3, 'active')`,
        [ent, uuidv7(), ENTERPRISE],
      );
      await c.query("select set_config('app.tenant_id', $1, true)", [grow]);
      await c.query(
        `insert into billing.subscriptions (tenant_id, id, plan_id, status) values ($1, $2, $3, 'active')`,
        [grow, uuidv7(), GROWTH],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    const store = createEntitlementStore({ pool: app, clock });
    const { resolved } = await store.summary(ent);
    for (const key of future) expect(resolved.features.get(key)?.enabled).toBe(true);
    for (const key of future) expect(await store.isEnabled(grow, key)).toBe(false);
  });
});

describe("schema", () => {
  it("every billing table has RLS, and the app role cannot write platform rows", async () => {
    const missing = await findTablesWithoutRls(migrator, ["billing"]);
    expect(missing).toEqual([]);
    const t = await newTenant();
    await expect(
      q(t, "insert into billing.plans (id, code, name) values ($1, 'evil', 'Evil')", [uuidv7()]),
    ).rejects.toThrow();
    const plans = await q<{ code: string }>(t, "select code from billing.plans order by code");
    expect(plans.map((p) => p.code)).toEqual(["enterprise", "growth", "payg", "starter", "trial"]);
  });
});

describe("GET /v1/billing/subscription", () => {
  const billing = createBillingModule();
  const matrix = matrixFromRows(createCatalog(billing.permissions), [
    { role: "manager", permission: "billing:view" as const },
  ]);
  const appFor = (tenantId: string, role: string) => {
    const a = new OpenAPIHono<AppEnv>();
    a.use("*", async (c, next) => {
      c.set("requestId", "r");
      c.set("auth", {
        kind: "user",
        userId: uuidv7(),
        sessionId: uuidv7(),
        tenantId,
        roles: [role],
        branchScope: "all",
        permissionsVersion: 1,
      });
      await next();
    });
    a.use("*", policyMiddleware(matrix));
    billing.routes(a, {
      pool: app,
      clock,
      ids: { uuidv7 },
      entitlements: createEntitlementStore({ pool: app, clock }),
    });
    a.onError((err, c) => {
      const p = toProblem(err, "r");
      return c.json(p, p.status as 404);
    });
    return a;
  };

  it("shows plan and status to billing:view holders, 404 to others", async () => {
    const t = await newTenant();
    const ok = await appFor(t, "manager").request("/v1/billing/subscription");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ plan: { code: "trial" }, status: "trialing" });
    expect((await appFor(t, "cashier").request("/v1/billing/subscription")).status).toBe(404);
  });
});

describe("usage metering 0005", () => {
  const sale = (tenantId: string, saleId: string, businessDate = "2026-12-10") => ({
    type: "sales.sale.completed",
    payload: {
      tenantId,
      data: { saleId, businessDate, completedAt: `${businessDate}T10:00:00.000Z` },
    },
  });
  const shift = (tenantId: string, terminalId: string, businessDate = "2026-12-10") => ({
    type: "sales.shift.opened",
    payload: {
      tenantId,
      data: { terminalId, businessDate, openedAt: `${businessDate}T08:00:00.000Z` },
    },
  });
  const feed = async (tenantId: string, events: { type: string; payload: unknown }[]) => {
    const c = createBillingUsageConsumer();
    await withTenantTx(migrator, { tenantId, requestId: "t" }, async (tx) => {
      for (const e of events) await c.handle(e, { client: tx as unknown as pg.PoolClient });
    });
  };
  const used = async (t: string) =>
    Object.fromEntries(
      (
        await q<{ key: string; used: string; period: string }>(
          t,
          "select key, used from billing.usage_counters",
        )
      ).map((r) => [r.key, Number(r.used)]),
    );
  let withUsage: string;
  beforeAll(async () => {
    const dir = join(tmp, "migrations");
    await copyFile(join(billingSrc, "0003_usage.sql"), join(dir, "0003_usage.sql"));
    await migrate(db.url("migrator"), [
      { module: "tenancy", dir: join(root, "tenancy", "migrations") },
      { module: "billing", dir },
    ]);
    withUsage = await newTenant();
  });

  it("counts a sale once on duplicate and replay; two shifts on one terminal-day are one terminal-day", async () => {
    const t = withUsage;
    await feed(t, [sale(t, "s1"), sale(t, "s1"), sale(t, "s2")]);
    await feed(t, [sale(t, "s1"), shift(t, "T1"), shift(t, "T1"), shift(t, "T2")]);
    await feed(t, [shift(t, "T1", "2026-12-11")]);
    expect(await used(t)).toEqual({ sales: 2, terminal_days: 3 });
  });

  it("is tenant-scoped", async () => {
    const other = await newTenant();
    expect(await used(other)).toEqual({});
  });

  it("refuses the next call over a quota until the period resets; no limit = no quota (PAYG, unmetered)", async () => {
    const t = await newTenant();
    let now = Date.parse("2026-12-15T10:00:00Z");
    const store = createEntitlementStore({ pool: app, clock: { now: () => now }, ttlMs: 0 });
    await store.checkQuota?.(t, "insights.ai"); // no limit row on the plan: unlimited
    // Test-only limit as a manual grant: insights.ai = 100 calls a month.
    await withTenantTx(migrator, { tenantId: t, requestId: "t" }, async (tx) => {
      await tx.query(
        `insert into billing.entitlement_grants (id, tenant_id, key, enabled, limit_value, source, reason, starts_at)
         values ($1, $2, 'insights.ai', true, 100, 'manual', 'test', '2020-01-01')`,
        [uuidv7(), t],
      );
      await tx.query(
        "insert into billing.usage_counters (tenant_id, key, period, used) values ($1, 'insights.ai', '2026-12-01', 99)",
        [t],
      );
    });
    await store.checkQuota?.(t, "insights.ai"); // 99 of 100: still allowed
    await withTenantTx(migrator, { tenantId: t, requestId: "t" }, (tx) =>
      tx.query("update billing.usage_counters set used = 100 where tenant_id = $1", [t]),
    );
    await expect(store.checkQuota?.(t, "insights.ai")).rejects.toMatchObject({
      code: "LIMIT_REACHED",
      details: { entitlement: { key: "insights.ai", limit: 100, plans: [] } },
    });
    // Plans that enable a flag, or give more than a cap (unlimited counts).
    expect(await store.plansWith(t, "no.such.key")).toEqual([]);
    expect((await store.plansWith(t, "loyalty")).sort()).toEqual([
      "enterprise",
      "growth",
      "payg",
      "trial",
    ]);
    expect((await store.plansWith(t, "terminals.max", 2)).sort()).toEqual([
      "enterprise",
      "growth",
      "payg",
    ]);
    await store.checkQuota?.(t, "api.public"); // other key unaffected
    now = Date.parse("2027-01-01T00:00:00Z"); // next period: counter row absent
    await store.checkQuota?.(t, "insights.ai");

    // A metering counter with no limit row never blocks, however high (PAYG / sales are never capped).
    const payg = await newTenant();
    await withTenantTx(migrator, { tenantId: payg, requestId: "t" }, (tx) =>
      tx.query(
        "insert into billing.usage_counters (tenant_id, key, period, used) values ($1, 'sales', '2027-01-01', 999999)",
        [payg],
      ),
    );
    await store.checkQuota?.(payg, "sales");
  });
});
