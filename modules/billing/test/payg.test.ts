import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { PLATFORM_ADMIN_ROLE } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEntitlementStore } from "../src/entitlement-store.ts";
import { createBillingModule, previousPeriod, runUsageInvoices } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");
const STARTER = "01a27a53-b480-71c7-b114-8d55e19f299a";

let db: Awaited<ReturnType<typeof testDatabase>>;
let app: pg.Pool;
let admin: pg.Pool;
let worker: pg.Pool;
let platform: pg.Pool;
let tmp: string;
let now = Date.now();
const clock = { now: () => now };
const store = () => createEntitlementStore({ pool: app, clock, ttlMs: 3_600_000 });

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "billing-platform-"));
  // Billing needs only the base tenancy tables (up to the billing role backfill); later tenancy files are not its concern.
  const tdir = join(tmp, "tenancy");
  await mkdir(tdir);
  for (const f of (await readdir(join(root, "tenancy", "migrations"))).filter((n) => n < "0020"))
    await copyFile(join(root, "tenancy", "migrations", f), join(tdir, f));
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: join(root, "infra", "migrations") },
    { module: "audit", dir: join(root, "audit", "migrations") },
    { module: "tenancy", dir: tdir },
    { module: "billing", dir: join(root, "billing", "migrations") },
  ]);
  app = createPool(db.url("app"));
  admin = createPool(db.url("admin"));
  worker = createPool(db.url("worker"));
  platform = createPool(db.url("platform"));
}, 120_000);

afterAll(async () => {
  await Promise.all([app.end(), admin.end(), worker.end(), platform.end()]);
  await db.drop();
  await rm(tmp, { recursive: true, force: true });
});

const PAYG = "01a27a53-b485-7365-9187-315526c242e3";
const PERIOD = "2027-01-01";

async function tenant(plan = STARTER) {
  const id = uuidv7();
  await withTenantTx(app, { tenantId: id, requestId: "t" }, (tx) =>
    tx.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'T')", [id]),
  );
  await admin.query(
    `insert into billing.subscriptions (tenant_id, id, plan_id, status, created_at) values ($1, $2, $3, 'active', now())`,
    [id, uuidv7(), plan],
  );
  return id;
}
async function usage(t: string, rows: Record<string, number>) {
  for (const [k, n] of Object.entries(rows))
    await admin.query(
      "insert into billing.usage_counters (tenant_id, key, period, used) values ($1, $2, $3, $4)",
      [t, k, PERIOD, n],
    );
}

// A getter: the pool only exists after beforeAll.
const billing = createBillingModule({
  get platformPool() {
    return platform;
  },
});
function staff() {
  const a = new OpenAPIHono<AppEnv>();
  a.use("*", async (c, next) => {
    c.set("requestId", "r");
    c.set("auth", {
      kind: "user",
      userId: uuidv7(),
      sessionId: uuidv7(),
      tenantId: null,
      roles: [PLATFORM_ADMIN_ROLE],
      branchScope: [],
      permissionsVersion: 0,
    });
    await next();
  });
  billing.routes(a, { pool: app, clock, ids: { uuidv7 }, entitlements: store() });
  a.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  return a;
}
const send = (path: string, body: unknown, a = staff()) =>
  a.request(`/v1/platform/billing/payg${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": uuidv7() },
    body: JSON.stringify(body),
  });
const setPrices = (
  currency: "LKR" | "USD",
  prices = { sales: 500, terminal_days: 20000, "insights.ai": 1000 },
  a = staff(),
) =>
  a.request("/v1/platform/billing/payg/prices", {
    method: "PUT",
    headers: { "content-type": "application/json", "idempotency-key": uuidv7() },
    body: JSON.stringify({ currency, prices, reason: "set" }),
  });
const planOf = async (t: string) =>
  (
    await admin.query<{ code: string }>(
      "select p.code from billing.subscriptions s join billing.plans p on p.id = s.plan_id where s.tenant_id = $1",
      [t],
    )
  ).rows[0]?.code;
const runJob = () =>
  runUsageInvoices({ pool: worker, ids: { uuidv7 }, now: () => new Date("2027-02-03T04:00:00Z") });

describe("pay-as-you-go", () => {
  it("only eligible tenants move; staff only; audited", async () => {
    const t = await tenant();
    const move = { tenantId: t, currency: "LKR", reason: "asked" };
    expect((await send("/move", move)).status).toBe(409);
    expect(await planOf(t)).toBe("starter");
    expect((await send("/eligibility", { tenantId: t, eligible: true, reason: "ok" })).status).toBe(
      200,
    );
    expect((await send("/move", move)).status).toBe(409); // eligible, but PAYG unpriced
    expect((await setPrices("LKR")).status).toBe(200);
    expect((await send("/move", move)).status).toBe(200);
    expect(await planOf(t)).toBe("payg");
    expect((await setPrices("LKR")).status).toBe(200); // idempotent upsert, audited for payg tenants
    expect((await send("/move", move)).status).toBe(409); // already payg
    const actions = (
      await admin.query<{ action: string }>(
        "select action from audit.audit_log where tenant_id = $1 order by at",
        [t],
      )
    ).rows.map((r) => r.action);
    expect(actions).toEqual([
      "billing.payg.eligibility_set",
      "billing.payg.moved",
      "billing.payg.prices_set",
    ]);
    // not staff: 404, nothing written
    const t2 = await tenant();
    const user = new OpenAPIHono<AppEnv>();
    user.use("*", async (c, next) => {
      c.set("requestId", "r");
      c.set("auth", {
        kind: "user",
        userId: uuidv7(),
        sessionId: uuidv7(),
        tenantId: t2,
        roles: ["owner"],
        branchScope: [],
        permissionsVersion: 0,
      });
      await next();
    });
    billing.routes(user, { pool: app, clock, ids: { uuidv7 }, entitlements: store() });
    user.onError((err, c) => {
      const p = toProblem(err, "r");
      return c.json(p, p.status as 404);
    });
    expect(
      (await send("/eligibility", { tenantId: t2, eligible: true, reason: "x" }, user)).status,
    ).toBe(404);
    expect((await send("/move", { tenantId: t2, currency: "LKR", reason: "x" }, user)).status).toBe(
      404,
    );
  });

  it("monthly invoice = counters x unit prices, VAT on top, through the shared numbering", async () => {
    await setPrices("LKR");
    const t = await tenant(PAYG);
    await admin.query(
      "update billing.subscriptions set billing_currency = 'LKR' where tenant_id = $1",
      [t],
    );
    await usage(t, { sales: 1000, terminal_days: 3, "insights.ai": 7 });
    expect(await runJob()).toBe(1);
    const r = await admin.query<{
      number: string;
      subtotal_minor: string;
      vat_minor: string;
      total_minor: string;
      currency: string;
      lines: { key: string; amountMinor: number }[];
    }>(
      "select number, subtotal_minor, vat_minor, total_minor, currency, lines from billing.invoices where tenant_id = $1",
      [t],
    );
    const inv = r.rows[0];
    // seed LKR: sales 500, terminal_days 20000, insights.ai 1000 -> 500000 + 60000 + 7000
    expect(inv?.subtotal_minor).toBe("567000");
    expect(inv?.vat_minor).toBe("102060"); // 18%
    expect(inv?.total_minor).toBe("669060");
    expect(inv?.currency).toBe("LKR");
    expect(inv?.lines.map((l) => l.key)).toEqual(["insights.ai", "sales", "terminal_days"]);
    const ev = await admin.query(
      "select 1 from infra.outbox where tenant_id = $1 and type like '%invoice.issued%'",
      [t],
    );
    expect(ev.rows.length).toBe(1);
  });

  it("re-running the monthly job issues no duplicate", async () => {
    await setPrices("USD");
    const t = await tenant(PAYG);
    await admin.query(
      "update billing.subscriptions set billing_currency = 'USD' where tenant_id = $1",
      [t],
    );
    await usage(t, { sales: 10 });
    expect(await runJob()).toBe(1);
    expect(await runJob()).toBe(0);
    const n = await admin.query("select 1 from billing.invoices where tenant_id = $1", [t]);
    expect(n.rows.length).toBe(1);
    // a fixed-price tenant with the same usage is never billed per unit
    const fixed = await tenant(STARTER);
    await usage(fixed, { sales: 10 });
    await runJob();
    expect(
      (await admin.query("select 1 from billing.invoices where tenant_id = $1", [fixed])).rows
        .length,
    ).toBe(0);
  });

  it("never stops a pay-as-you-go tenant on quota", async () => {
    const t = await tenant(PAYG);
    await admin.query(
      "insert into billing.plan_features (plan_id, key, enabled, limit_value, unlimited) values ($1, 'insights.ai', true, 1, false)",
      [PAYG],
    );
    now = Date.parse("2027-01-15T00:00:00Z");
    await usage(t, { "insights.ai": 99 });
    await store().checkQuota?.(t, "insights.ai");
    const s = await tenant(STARTER);
    await admin.query(
      "insert into billing.plan_features (plan_id, key, enabled, limit_value, unlimited) values ($1, 'insights.ai', true, 1, false) on conflict (plan_id, key) do update set limit_value = 1",
      [STARTER],
    );
    await usage(s, { "insights.ai": 99 });
    await expect(store().checkQuota?.(s, "insights.ai")).rejects.toMatchObject({
      code: "LIMIT_REACHED",
    });
  });
});

describe("pay-as-you-go edges", () => {
  it("unknown tenant is 404 and eligibility can be withdrawn", async () => {
    const ghost = uuidv7();
    expect(
      (await send("/eligibility", { tenantId: ghost, eligible: true, reason: "x" })).status,
    ).toBe(404);
    expect((await send("/move", { tenantId: ghost, currency: "USD", reason: "x" })).status).toBe(
      404,
    );
    const t = await tenant();
    await send("/eligibility", { tenantId: t, eligible: true, reason: "x" });
    await send("/eligibility", { tenantId: t, eligible: false, reason: "x" });
    expect((await send("/move", { tenantId: t, currency: "USD", reason: "x" })).status).toBe(409);
    await admin.query(
      "update billing.subscriptions set payg_eligible = true, status = 'canceled' where tenant_id = $1",
      [t],
    );
    expect((await send("/move", { tenantId: t, currency: "USD", reason: "x" })).status).toBe(409);
  });

  it("a trial moved to pay-as-you-go becomes active", async () => {
    await setPrices("USD");
    const t = await tenant();
    await admin.query(
      "update billing.subscriptions set status = 'trialing', trial_ends_at = now() + interval '5 days', payg_eligible = true where tenant_id = $1",
      [t],
    );
    expect((await send("/move", { tenantId: t, currency: "USD", reason: "x" })).status).toBe(200);
    const r = await admin.query<{ status: string; trial_ends_at: Date | null }>(
      "select status, trial_ends_at from billing.subscriptions where tenant_id = $1",
      [t],
    );
    expect(r.rows[0]).toEqual({ status: "active", trial_ends_at: null });
  });

  it("previousPeriod crosses the year edge; no usage or zero-priced usage issues nothing", async () => {
    expect(previousPeriod(new Date("2027-01-10T00:00:00Z"))).toBe("2026-12-01");
    const quiet = await tenant(PAYG);
    await admin.query(
      "update billing.subscriptions set billing_currency = 'LKR' where tenant_id = $1",
      [quiet],
    );
    const unpriced = await tenant(PAYG);
    await admin.query(
      "update billing.subscriptions set billing_currency = 'LKR' where tenant_id = $1",
      [unpriced],
    );
    await usage(unpriced, { "api.public": 5 }); // counter with no unit price: no line, no invoice
    await runJob();
    for (const t of [quiet, unpriced])
      expect(
        (await admin.query("select 1 from billing.invoices where tenant_id = $1", [t])).rows.length,
      ).toBe(0);
  });
});
