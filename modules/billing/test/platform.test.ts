import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { EntitlementsChangedV1 } from "@wise-biz/contracts";
import {
  createPool,
  findPlatformPolicyRoleLeaks,
  findTablesWithoutRls,
  migrate,
  withTenantTx,
} from "@wise-biz/db";
import { toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { PLATFORM_ADMIN_ROLE } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEntitlementStore } from "../src/entitlement-store.ts";
import { createBillingModule, runDowngrades, runLifecycle } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");
const STARTER = "01a27a53-b480-71c7-b114-8d55e19f299a";
const DAY = 86_400_000;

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

/** Tenant + subscription, as the platform would find it. */
async function tenant(opts: { status?: string; trialDays?: number; plan?: string } = {}) {
  const id = uuidv7();
  await withTenantTx(app, { tenantId: id, requestId: "t" }, (tx) =>
    tx.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'T')", [id]),
  );
  await admin.query(
    `insert into billing.subscriptions (tenant_id, id, plan_id, status, trial_ends_at, created_at)
     values ($1, $2, $3, $4, now() + make_interval(days => $5), now())`,
    [
      id,
      uuidv7(),
      opts.plan ?? "01a27a53-b3be-745c-98a5-4ea7f017e1ae",
      opts.status ?? "trialing",
      opts.trialDays ?? 14,
    ],
  );
  return id;
}

// A getter: the pool only exists after beforeAll.
const billing = createBillingModule({
  writeCap: { take: () => Promise.resolve(0) },
  get platformPool() {
    return platform;
  },
});
function appFor(roles: string[], ents = store()) {
  const a = new OpenAPIHono<AppEnv>();
  const userId = uuidv7();
  a.use("*", async (c, next) => {
    c.set("requestId", "r");
    c.set("auth", {
      kind: "user",
      userId,
      sessionId: uuidv7(),
      tenantId: null,
      roles,
      branchScope: [],
      permissionsVersion: 0,
    });
    await next();
  });
  billing.routes(a, { pool: app, clock, ids: { uuidv7 }, entitlements: ents });
  a.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  return a;
}
const staff = () => appFor([PLATFORM_ADMIN_ROLE]);
const send = (
  a: OpenAPIHono<AppEnv>,
  method: string,
  path: string,
  body?: unknown,
  key = uuidv7(),
) =>
  a.request(`/v1/platform/billing${path}`, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const audit = async (t: string) =>
  (
    await admin.query<{ action: string }>(
      "select action from audit.audit_log where tenant_id = $1 order by at",
      [t],
    )
  ).rows.map((r) => r.action);
const events = async (t: string) =>
  (
    await admin.query<{ type: string; payload: { data: { version: number } } }>(
      "select type, payload from infra.outbox where tenant_id = $1 order by id",
      [t],
    )
  ).rows;

describe("platform access", () => {
  it("404 for non-platform actors on every route", async () => {
    const t = await tenant();
    const a = appFor(["owner", "manager"]);
    const body = { reason: "x", tenantId: t };
    for (const [m, p, b] of [
      ["GET", "/plans"],
      ["PUT", "/plans/starter", { reason: "x", features: [], prices: [] }],
      ["GET", `/tenants/${t}`],
      ["POST", "/grants", { ...body, key: "sso", source: "manual" }],
      ["POST", "/grants/end", { ...body, grantId: uuidv7() }],
      ["POST", "/trial/extend", { ...body, days: 1 }],
      ["POST", "/downgrade", { ...body, planCode: "starter" }],
    ] as const)
      expect((await send(a, m, p, b)).status, `${m} ${p}`).toBe(404);
    expect(await audit(t)).toEqual([]);
  });
});

describe("plan edits", () => {
  it("flipping a feature takes effect at once for its tenants, and is audited per tenant", async () => {
    const t = await tenant({ plan: STARTER, status: "active" });
    const ents = store();
    expect(await ents.isEnabled(t, "loyalty")).toBe(false); // warms the cache
    const res = await send(appFor([PLATFORM_ADMIN_ROLE], ents), "PUT", "/plans/starter", {
      reason: "give starter loyalty",
      features: [
        { key: "loyalty", enabled: true },
        { key: "terminals.max", enabled: true, limit: 3 },
      ],
      prices: [
        { currency: "LKR", amountMinor: 990_000 },
        { currency: "USD", amountMinor: 3_000 },
      ],
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as { affectedTenants: number }).toMatchObject({ code: "starter" });
    expect(await ents.isEnabled(t, "loyalty")).toBe(true); // same store instance: cache dropped
    expect((await ents.summary(t)).resolved.features.get("terminals.max")?.limit).toBe(3);
    expect(await audit(t)).toContain("billing.plan.edited");
    const ev = await events(t);
    expect(ev.map((e) => e.type)).toContain("billing.entitlements.changed");
    for (const e of ev.filter((x) => x.type === "billing.entitlements.changed"))
      EntitlementsChangedV1.parse(e.payload);
    const prices = await admin.query(
      "select currency, amount_minor from billing.plan_prices order by currency",
    );
    expect(prices.rows).toEqual([
      { currency: "LKR", amount_minor: "990000" },
      { currency: "USD", amount_minor: "3000" },
    ]);

    // and back off
    await send(appFor([PLATFORM_ADMIN_ROLE], ents), "PUT", "/plans/starter", {
      reason: "revert",
      features: [],
      prices: [],
    });
    expect(await ents.isEnabled(t, "loyalty")).toBe(false);
  });

  it("refuses unknown and duplicate keys, and a plan that does not exist", async () => {
    const a = staff();
    expect(
      (
        await send(a, "PUT", "/plans/starter", {
          reason: "x",
          features: [{ key: "nope", enabled: true }],
          prices: [],
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await send(a, "PUT", "/plans/starter", {
          reason: "x",
          features: [
            { key: "loyalty", enabled: true },
            { key: "loyalty", enabled: false },
          ],
          prices: [],
        })
      ).status,
    ).toBe(422);
    expect(
      (await send(a, "PUT", "/plans/missing", { reason: "x", features: [], prices: [] })).status,
    ).toBe(404);
  });

  it("a tenant-scoped transaction cannot write platform plan rows", async () => {
    const t = await tenant();
    await expect(
      withTenantTx(app, { tenantId: t, requestId: "t" }, (tx) =>
        tx.query("delete from billing.plan_features where plan_id = $1", [STARTER]),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("grants", () => {
  it("tenant detail lists its grants; plans list returns plans", async () => {
    const t = await tenant({ plan: STARTER, status: "active" });
    const a = staff();
    await send(a, "POST", "/grants", { tenantId: t, key: "sso", source: "manual", reason: "r" });
    const d = (await (await send(a, "GET", `/tenants/${t}`)).json()) as {
      planCode: string;
      grants: { key: string; endsAt: string | null }[];
    };
    expect(d.planCode).toBe("starter");
    expect(d.grants).toMatchObject([{ key: "sso", endsAt: null }]);
    const plans = await (await send(a, "GET", "/plans")).json();
    expect(JSON.stringify(plans)).toContain("starter");
  });

  it("a platform write works on a suspended tenant", async () => {
    const t = await tenant({ plan: STARTER, status: "suspended" });
    const res = await send(staff(), "POST", "/grants", {
      tenantId: t,
      key: "sso",
      source: "manual",
      reason: "r",
    });
    expect(res.status).toBeLessThan(300);
  });

  it("applies, stops after its end date, and can be ended early; each is audited", async () => {
    const t = await tenant({ plan: STARTER, status: "active" });
    const ents = store();
    const a = appFor([PLATFORM_ADMIN_ROLE], ents);
    now = Date.now();
    expect(await ents.isEnabled(t, "sso")).toBe(false);
    const res = await send(a, "POST", "/grants", {
      tenantId: t,
      key: "sso",
      source: "promo",
      reason: "launch promo",
      startsAt: new Date(now - 1000).toISOString(),
      endsAt: new Date(now + 10 * DAY).toISOString(),
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(await ents.isEnabled(t, "sso")).toBe(true);
    now += 11 * DAY;
    ents.invalidate(t); // TTL backstop; the grant window itself ended
    expect(await ents.isEnabled(t, "sso")).toBe(false);

    now = Date.now();
    const open = await send(a, "POST", "/grants", {
      tenantId: t,
      key: "mcp.store",
      source: "manual",
      reason: "support",
    });
    const openId = ((await open.json()) as { id: string }).id;
    expect(await ents.isEnabled(t, "mcp.store")).toBe(true);
    expect(
      (await send(a, "POST", "/grants/end", { tenantId: t, grantId: openId, reason: "done" }))
        .status,
    ).toBe(200);
    now += 5; // window check: a grant cannot end at its own start instant
    expect(await ents.isEnabled(t, "mcp.store")).toBe(false);
    expect(
      (await send(a, "POST", "/grants/end", { tenantId: t, grantId: openId, reason: "again" }))
        .status,
    ).toBe(404);
    expect(id).toBeTruthy();
    expect(await audit(t)).toEqual([
      "billing.grant.created",
      "billing.grant.created",
      "billing.grant.ended",
    ]);
    expect((await events(t)).length).toBe(6); // per write: subscription.changed + entitlements.changed;
  });

  it("unknown tenant 404; bad window 422; same idempotency key replays one grant", async () => {
    const a = staff();
    expect(
      (
        await send(a, "POST", "/grants", {
          tenantId: uuidv7(),
          key: "sso",
          source: "manual",
          reason: "x",
        })
      ).status,
    ).toBe(404);
    const t = await tenant();
    const bad = await send(a, "POST", "/grants", {
      tenantId: t,
      key: "sso",
      source: "manual",
      reason: "x",
      startsAt: "2030-01-02T00:00:00Z",
      endsAt: "2030-01-01T00:00:00Z",
    });
    expect(bad.status).toBe(422);
    const key = uuidv7();
    const body = { tenantId: t, key: "sso", source: "manual", reason: "once" };
    await send(a, "POST", "/grants", body, key);
    await send(a, "POST", "/grants", body, key);
    const n = await admin.query("select 1 from billing.entitlement_grants where tenant_id = $1", [
      t,
    ]);
    expect(n.rowCount).toBe(1);
  });
});

describe("trial extension", () => {
  it("extends up to 30 days in total and refuses beyond", async () => {
    const t = await tenant({ trialDays: 14 });
    const ents = store();
    const a = appFor([PLATFORM_ADMIN_ROLE], ents);
    const before = (await ents.summary(t)).inputs.trialEndsAt;
    const ok = await send(a, "POST", "/trial/extend", {
      tenantId: t,
      days: 10,
      reason: "evaluating",
    });
    expect(ok.status).toBe(200);
    const after = (await ents.summary(t)).inputs.trialEndsAt;
    expect(Date.parse(after ?? "") - Date.parse(before ?? "")).toBe(10 * DAY);
    expect(
      (await send(a, "POST", "/trial/extend", { tenantId: t, days: 7, reason: "too long" })).status,
    ).toBe(422); // 24 + 7 > 30
    expect(
      (await send(a, "POST", "/trial/extend", { tenantId: t, days: 6, reason: "to the cap" }))
        .status,
    ).toBe(200);
    expect(
      (await send(a, "POST", "/trial/extend", { tenantId: t, days: 1, reason: "over" })).status,
    ).toBe(422);
    expect(
      (await send(a, "POST", "/trial/extend", { tenantId: t, days: 31, reason: "x" })).status,
    ).toBe(422);
    expect(await audit(t)).toEqual(["billing.trial.extended", "billing.trial.extended"]);
  });

  it("a tenant that is not on a trial conflicts", async () => {
    const t = await tenant({ status: "active", plan: STARTER });
    expect(
      (await send(staff(), "POST", "/trial/extend", { tenantId: t, days: 1, reason: "x" })).status,
    ).toBe(409);
  });
});

describe("downgrade at period end", () => {
  const GROWTH = "01a27a53-b485-7363-8b2b-f12dcf61b0ec";
  const planOf = async (t: string) =>
    (
      await admin.query<{ plan_id: string }>(
        "select plan_id from billing.subscriptions where tenant_id = $1",
        [t],
      )
    ).rows[0]?.plan_id;
  const run = () => runDowngrades({ pool: worker, ids: { uuidv7 }, now: () => new Date(now) });

  it("is scheduled by platform staff, changes nothing before the period ends, then applies once", async () => {
    // Earlier tests edit starter's features: pin the three caps this test asserts.
    await admin.query("delete from billing.plan_features where plan_id = $1 and key like '%.max'", [
      STARTER,
    ]);
    await admin.query(
      `insert into billing.plan_features (plan_id, key, enabled, limit_value, unlimited)
       values ($1, 'branches.max', true, 1, false), ($1, 'terminals.max', true, 2, false), ($1, 'users.max', true, 5, false)`,
      [STARTER],
    );
    const t = await tenant({ plan: GROWTH, status: "active" });
    const end = new Date(now + 10 * DAY);
    await admin.query(
      "update billing.subscriptions set current_period_end = $2 where tenant_id = $1",
      [t, end],
    );
    const res = await send(staff(), "POST", "/downgrade", {
      tenantId: t,
      planCode: "starter",
      reason: "asked",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as { effectiveAt: string }).effectiveAt).toBe(end.toISOString());
    expect(await audit(t)).toContain("billing.downgrade.scheduled");

    expect(await run()).toBe(0);
    expect(await planOf(t)).toBe(GROWTH);

    now += 11 * DAY;
    expect(await run()).toBe(1);
    expect(await planOf(t)).toBe(STARTER);
    expect(await run()).toBe(0); // idempotent
    expect(await audit(t)).toContain("billing.subscription.downgraded");
    const down = (await events(t)).find((e) => e.type === "billing.subscription.downgraded");
    expect((down?.payload as unknown as { data: { limits: object } }).data.limits).toEqual({
      branches: 1,
      terminals: 2,
      users: 5,
    });
  });

  it("resolves the new caps from plan and live grants: unlimited, disabled and granted keys", async () => {
    await admin.query("delete from billing.plan_features where plan_id = $1 and key like '%.max'", [
      STARTER,
    ]);
    await admin.query(
      `insert into billing.plan_features (plan_id, key, enabled, limit_value, unlimited)
       values ($1, 'branches.max', true, null, true), ($1, 'terminals.max', false, null, false)`,
      [STARTER],
    );
    const t = await tenant({ plan: GROWTH, status: "active" });
    const end = new Date(now + 5 * DAY);
    await admin.query(
      "update billing.subscriptions set current_period_end = $2 where tenant_id = $1",
      [t, end],
    );
    const c = await admin.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [t]);
      await c.query(
        `insert into billing.entitlement_grants (tenant_id, id, key, enabled, limit_value, source, reason, starts_at, ends_at)
         values ($1, $2, 'users.max', true, 9, 'manual', 'support', $3, $4)`,
        [t, uuidv7(), new Date(now - DAY), new Date(now + 60 * DAY)],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    const res = await send(staff(), "POST", "/downgrade", {
      tenantId: t,
      planCode: "starter",
      reason: "asked",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    now += 6 * DAY;
    expect(await run()).toBe(1);
    const down = (await events(t)).find((e) => e.type === "billing.subscription.downgraded");
    // branches unlimited -> null (no cap); terminals disabled -> 0; users from the live grant.
    expect((down?.payload as unknown as { data: { limits: object } }).data.limits).toEqual({
      branches: null,
      terminals: 0,
      users: 9,
    });
  });

  it("refuses a tenant without a billing period, and an unknown plan", async () => {
    const t = await tenant({ plan: GROWTH, status: "active" });
    expect(
      (await send(staff(), "POST", "/downgrade", { tenantId: t, planCode: "starter", reason: "x" }))
        .status,
    ).toBe(409);
    expect(
      (
        await send(staff(), "POST", "/downgrade", {
          tenantId: t,
          planCode: "nope_plan",
          reason: "x",
        })
      ).status,
    ).toBe(422);
  });
});

describe("schema", () => {
  it("every billing table has RLS", async () => {
    expect(await findTablesWithoutRls(admin, ["billing"])).toEqual([]);
  });
});

describe("manual suspend and reactivate", () => {
  const subRow = async (t: string) =>
    (
      await admin.query<{ status: string; manual_hold: boolean }>(
        "select status, manual_hold from billing.subscriptions where tenant_id = $1",
        [t],
      )
    ).rows[0];

  it("404 for non-staff; reason required; suspends with a hold, audited, named event", async () => {
    const t = await tenant({ status: "active" });
    const body = { tenantId: t, reason: "chargeback dispute" };
    expect((await send(appFor(["owner"]), "POST", "/subscription/suspend", body)).status).toBe(404);
    expect((await send(staff(), "POST", "/subscription/suspend", { tenantId: t })).status).toBe(
      422,
    );
    expect((await send(staff(), "POST", "/subscription/suspend", body)).status).toBe(200);
    expect(await subRow(t)).toMatchObject({ status: "suspended", manual_hold: true });
    expect(await audit(t)).toContain("billing.subscription.status_changed");
    const types = (await events(t)).map((e) => e.type);
    expect(types).toContain("billing.subscription.suspended");
    expect(types).toContain("billing.entitlements.changed");
    // suspending twice is a conflict
    expect((await send(staff(), "POST", "/subscription/suspend", body)).status).toBe(409);
  });

  it("reactivates a suspended tenant (allowSuspended) and the job does not flip it back over an overdue invoice", async () => {
    const t = await tenant({ status: "active" });
    await admin.query(
      "update billing.subscriptions set payment_due_at = now() - interval '30 days' where tenant_id = $1",
      [t],
    );
    await send(staff(), "POST", "/subscription/suspend", { tenantId: t, reason: "dispute" });
    const res = await send(staff(), "POST", "/subscription/reactivate", {
      tenantId: t,
      reason: "dispute settled",
    });
    expect(res.status).toBe(200);
    expect(await subRow(t)).toMatchObject({ status: "active", manual_hold: false });
    await runLifecycle({ pool: worker, ids: { uuidv7 }, now: () => new Date(now + 60 * DAY) });
    expect((await subRow(t))?.status).toBe("active");
    // an active tenant cannot be "reactivated"
    expect(
      (await send(staff(), "POST", "/subscription/reactivate", { tenantId: t, reason: "again" }))
        .status,
    ).toBe(409);
  });
});

describe("platform settings", () => {
  const value = async (k: string) =>
    (await admin.query<{ value: number }>("select value from billing.settings where key = $1", [k]))
      .rows[0]?.value;

  it("404 for non-staff; ranges and cross-field rule enforced; update is audited per tenant", async () => {
    const t = await tenant({ status: "active" });
    const put = (a: OpenAPIHono<AppEnv>, b: unknown) => send(a, "PUT", "/settings", b);
    expect((await put(appFor(["owner"]), { vat_rate_bps: 1500, reason: "x" })).status).toBe(404);
    expect((await put(staff(), { vat_rate_bps: 20_000, reason: "x" })).status).toBe(422);
    expect((await put(staff(), { reason: "x" })).status).toBe(422);
    expect((await put(staff(), { vat_rate_bps: 1500 })).status).toBe(422); // reason required
    expect((await put(staff(), { suspension_notice_days: 99, reason: "x" })).status).toBe(422);
    expect((await put(staff(), { grant_notice_days: 7, reason: "x" })).status).toBe(422); // retired key
    expect(
      (await put(staff(), { grant_notice_first_days: 2, grant_notice_final_days: 5, reason: "x" }))
        .status,
    ).toBe(422); // the final notice cannot come before the first
    expect(await value("vat_rate_bps")).toBe(1800);
    const ok = await put(staff(), { vat_rate_bps: 1500, grace_days: 21, reason: "tax change" });
    expect(ok.status).toBe(200);
    expect(await value("vat_rate_bps")).toBe(1500);
    expect(await value("grace_days")).toBe(21);
    expect(await audit(t)).toContain("billing.settings.updated");
    await put(staff(), { vat_rate_bps: 1800, grace_days: 14, reason: "restore" });
  });
});

describe("platform database role", () => {
  /** A transaction with the platform flag, rolled back: what the policies alone let a role do. */
  async function flagged<T>(
    pool: pg.Pool,
    fn: (c: pg.PoolClient) => Promise<T>,
    tenantId = "",
  ): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query(
        "select set_config('app.platform', 'on', true), set_config('app.tenant_id', $1, true)",
        [tenantId],
      );
      return await fn(c);
    } finally {
      await c.query("rollback");
      c.release();
    }
  }

  it("wb_app with the platform flag reads no platform-only rows and writes nothing", async () => {
    await tenant({ plan: STARTER, status: "active" });
    // Prices are not seeded by a migration: without a row, "reads nothing" would prove nothing.
    const payg = "select id from billing.plans where code = 'payg' and tenant_id is null";
    await admin.query(
      `insert into billing.plan_prices (plan_id, currency, amount_minor)
       select id, 'LKR', 1 from (${payg}) p on conflict do nothing`,
    );
    await admin.query(
      `insert into billing.plan_unit_prices (plan_id, currency, key, amount_minor)
       select id, 'LKR', 'role.test', 1 from (${payg}) p on conflict do nothing`,
    );
    for (const table of ["plan_features", "plan_prices", "plan_unit_prices", "subscriptions"]) {
      const seeded = await admin.query(`select 1 from billing.${table} limit 1`);
      expect(seeded.rowCount, `${table} has rows`).toBe(1);
      const r = await flagged(app, (c) => c.query(`select 1 from billing.${table}`));
      expect(r.rowCount, table).toBe(0);
    }
    for (const sql of [
      "insert into billing.plan_features (plan_id, key, enabled, unlimited) select id, 'sso', true, false from billing.plans where code = 'starter'",
      "update billing.plan_features set enabled = false",
      "delete from billing.plan_features",
      "insert into billing.plan_prices (plan_id, currency, amount_minor) select id, 'LKR', 1 from billing.plans where code = 'starter'",
      "update billing.plan_prices set amount_minor = 0",
      "delete from billing.plan_prices",
      "insert into billing.plan_unit_prices (plan_id, currency, key, amount_minor) select id, 'LKR', 'x', 1 from billing.plans where code = 'payg'",
      "update billing.plan_unit_prices set amount_minor = 0",
      "delete from billing.plan_unit_prices",
      "insert into billing.settings (key, value) values ('x', 1)",
      "update billing.settings set value = 0",
      "delete from billing.settings",
    ])
      await expect(
        flagged(app, (c) => c.query(sql)),
        sql,
      ).rejects.toThrow(/permission denied/);
    const moved = await flagged(app, (c) =>
      c.query("update billing.subscriptions set updated_at = now()"),
    );
    expect(moved.rowCount).toBe(0);
  });

  it("tenants still read plans, their features and prices, and platform settings", async () => {
    const t = await tenant();
    await withTenantTx(app, { tenantId: t, requestId: "t" }, async (tx) => {
      for (const table of ["plans", "plan_features", "settings"])
        expect((await tx.query(`select 1 from billing.${table}`)).rowCount, table).toBeGreaterThan(
          0,
        );
      await tx.query("select 1 from billing.plan_prices");
      await tx.query("select 1 from billing.plan_unit_prices");
    });
  });

  it("wb_platform holds exactly these privileges", async () => {
    const tables = await admin.query<{ grant: string }>(
      `select n.nspname || '.' || c.relname || ' ' || p.priv as grant
         from pg_class c join pg_namespace n on n.oid = c.relnamespace,
              unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as p(priv)
        where c.relkind in ('r','p','v','m','f') and n.nspname not in ('pg_catalog','information_schema','public')
          and has_schema_privilege('wb_platform', n.oid, 'USAGE') and has_table_privilege('wb_platform', c.oid, p.priv)
        order by 1`,
    );
    expect(tables.rows.map((r) => r.grant).sort()).toEqual([
      "audit.snapshots SELECT",
      "billing.plan_features DELETE",
      "billing.plan_features INSERT",
      "billing.plan_features SELECT",
      "billing.plan_prices DELETE",
      "billing.plan_prices INSERT",
      "billing.plan_prices SELECT",
      "billing.plan_unit_prices INSERT",
      "billing.plan_unit_prices SELECT",
      "billing.plans SELECT",
      "billing.settings SELECT",
      "infra.dead_letters SELECT",
      "infra.idempotency_keys INSERT",
      "infra.idempotency_keys SELECT",
      "infra.platform_flags SELECT",
    ]);
    const columns = await admin.query<{ grant: string }>(
      `select table_schema || '.' || table_name || ' ' || privilege_type || ' ' ||
              string_agg(column_name::text, ',' order by column_name) as grant
         from information_schema.column_privileges c
        where grantee = 'wb_platform'
          and not has_table_privilege('wb_platform', format('%I.%I', table_schema, table_name), privilege_type)
        group by table_schema, table_name, privilege_type order by 1`,
    );
    expect(columns.rows.map((r) => r.grant).sort()).toEqual([
      "audit.audit_log INSERT action,actor_id,actor_type,after,before,device_id,entity,entity_id,ip,public_id,reason,request_id,tenant_id",
      "audit.snapshots INSERT actor_id,audit_public_id,id,kind,payload,request_id,restored_from,tenant_id",
      "billing.plan_unit_prices UPDATE amount_minor",
      "billing.settings UPDATE value",
      "billing.subscriptions SELECT created_at,entitlements_version,plan_id,status,tenant_id,trial_ends_at",
      "billing.subscriptions UPDATE entitlements_version,trial_ends_at,updated_at",
      "infra.dead_letters UPDATE discard_reason,replay_reason,replay_requested_at,replay_requested_by,resolved_at,resolved_by,status",
      "infra.idempotency_keys UPDATE created_at,expires_at,request_hash,response_body,response_headers,response_status,status",
      "infra.outbox INSERT headers,id,key,payload,tenant_id,topic,type,version",
      "infra.platform_flags UPDATE enabled,updated_at,updated_by",
    ]);
  });

  it("wb_platform can execute only the snapshot link and kill switch checks in the schemas it uses", async () => {
    const r = await admin.query(
      `select n.nspname || '.' || p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('audit','billing','infra') and p.prorettype <> 'trigger'::regtype
          and has_function_privilege('wb_platform', p.oid, 'EXECUTE')
        order by 1`,
    );
    expect(r.rows).toEqual([
      { name: "audit.snapshot_linked" },
      { name: "infra.platform_writes_enabled" },
    ]);
  });

  it("wb_platform cannot read tenant tables it was not granted", async () => {
    const t = await tenant();
    for (const sql of [
      "select 1 from tenancy.tenants",
      "select 1 from billing.entitlement_grants",
      "select 1 from billing.invoices",
      "select current_period_end from billing.subscriptions",
      "select 1 from audit.audit_log",
      "select 1 from infra.outbox",
    ])
      await expect(
        flagged(platform, (c) => c.query(sql), t),
        sql,
      ).rejects.toThrow(/permission denied/);
  });

  it("the platform plan list carries features (read through the platform pool)", async () => {
    const res = await send(staff(), "GET", "/plans");
    const body = (await res.json()) as { items: { code: string; features: unknown[] }[] };
    expect(body.items.find((p) => p.code === "trial")?.features.length).toBeGreaterThan(0);
  });

  it("without a platform pool the platform routes fail closed", async () => {
    const bare = createBillingModule();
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
    bare.routes(a, { pool: app, clock, ids: { uuidv7 }, entitlements: store() });
    a.onError((err, c) => {
      const p = toProblem(err, "r");
      return c.json(p, p.status as 500);
    });
    expect((await a.request("/v1/platform/billing/plans")).status).toBe(500);
  });

  it("no platform policy applies to another role", async () => {
    expect(await findPlatformPolicyRoleLeaks(admin)).toEqual([]);
  });
});
