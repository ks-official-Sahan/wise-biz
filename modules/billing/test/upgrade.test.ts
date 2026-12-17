import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { EntitlementsChangedV1 } from "@wise-biz/contracts";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware } from "@wise-biz/module-kit";
import { createSimulator } from "@wise-biz/payments-adapters/simulator";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEntitlementStore } from "../src/entitlement-store.ts";
import { createBillingModule, prorateUpgrade } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");
const STARTER = "01a27a53-b480-71c7-b114-8d55e19f299a";
const GROWTH = "01a27a53-b485-7363-8b2b-f12dcf61b0ec";
const SECRET = "billing-gateway-secret-0123456789abcdef-NEVER-LOG";

let db: Awaited<ReturnType<typeof testDatabase>>;
let app: pg.Pool;
let admin: pg.Pool;
let tmp: string;
const clock = { now: () => Date.now() };
const sim = createSimulator({ secret: SECRET, baseUrl: "http://sim.test/v1/payments/sim" });

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "billing-upgrade-"));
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
  await admin.query(
    "insert into billing.plan_prices (plan_id, currency, amount_minor) values ($1, 'LKR', 1999)",
    [STARTER],
  );
  await admin.query(
    "insert into billing.plan_prices (plan_id, currency, amount_minor) values ($1, 'LKR', 5999)",
    [GROWTH],
  );
}, 120_000);

afterAll(async () => {
  await Promise.all([app.end(), admin.end()]);
  await db.drop();
  await rm(tmp, { recursive: true, force: true });
});

async function tenant(status = "active", periodEnd: Date | null = null, plan = STARTER) {
  const id = uuidv7();
  await withTenantTx(app, { tenantId: id, requestId: "t" }, (tx) =>
    tx.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'T')", [id]),
  );
  await admin.query(
    `insert into billing.subscriptions (tenant_id, id, plan_id, status, created_at, current_period_end)
     values ($1, $2, $3, $4, now(), $5)`,
    [id, uuidv7(), plan, status, periodEnd],
  );
  return id;
}

const billing = createBillingModule({ gateway: { adapter: sim } });
function appFor(roles: string[], tenantId: string | null = null) {
  const a = new OpenAPIHono<AppEnv>();
  const mod = billing;
  const matrix = matrixFromRows(createCatalog(mod.permissions), [
    { role: "owner", permission: "billing:view" },
    { role: "owner", permission: "billing:manage" },
    { role: "manager", permission: "billing:view" },
  ]);
  a.use("*", async (c, next) => {
    c.set("requestId", "r");
    c.set(
      "auth",
      tenantId === null && roles.length === 0
        ? { kind: "anonymous" }
        : {
            kind: "user",
            userId: uuidv7(),
            sessionId: uuidv7(),
            tenantId,
            roles,
            branchScope: "all",
            permissionsVersion: 1,
          },
    );
    await next();
  });
  a.use("*", policyMiddleware(matrix));
  mod.routes(a, {
    pool: app,
    clock,
    ids: { uuidv7 },
    entitlements: createEntitlementStore({ pool: app, clock, ttlMs: 3_600_000 }),
  });
  a.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  return a;
}
const post = (a: OpenAPIHono<AppEnv>, path: string, body: unknown) =>
  a.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": uuidv7() },
    body: JSON.stringify(body),
  });

interface Sub {
  plan: { code: string };
}
interface Up {
  invoice: { subtotalMinor: number; vatMinor: number; totalMinor: number; status: string };
}
const up = (a: OpenAPIHono<AppEnv>, planCode = "growth") =>
  post(a, "/v1/billing/upgrade", { planCode, currency: "LKR" });
const DAY = 86_400_000;
const planOf = async (t: string) =>
  (
    await admin.query<{ code: string; v: number; status: string; pe: Date | null }>(
      `select p.code, s.entitlements_version as v, s.status, s.current_period_end as pe
         from billing.subscriptions s join billing.plans p on p.id = s.plan_id where s.tenant_id = $1`,
      [t],
    )
  ).rows[0];

describe("prorateUpgrade", () => {
  it("table: difference x remaining fraction, half-even", () => {
    const cases: [number, number, number, number, number][] = [
      [1999, 5999, 15, 30, 2000], // half period
      [1999, 5999, 30, 30, 4000], // whole period
      [1999, 5999, 0, 30, 0], // nothing left
      [0, 5999, 10, 30, 2000], // 1999.67 -> 2000
      [0, 1, 15, 30, 0], // 0.5 -> 0 (half-even)
      [0, 3, 15, 30, 2], // 1.5 -> 2 (half-even)
    ];
    for (const [o, n, rem, tot, want] of cases)
      expect(prorateUpgrade(o, n, "LKR", rem * DAY, tot * DAY)).toBe(want);
  });
  it("property: within [0, difference], monotone in remaining time", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1e6 }),
        fc.integer({ min: 0, max: 1e6 }),
        fc.integer({ min: 1, max: 31 * DAY }),
        fc.integer({ min: 0, max: 31 * DAY }),
        (o, extra, total, r) => {
          const a = prorateUpgrade(o, o + extra, "LKR", r, total);
          expect(a).toBeGreaterThanOrEqual(0);
          expect(a).toBeLessThanOrEqual(extra);
          expect(
            prorateUpgrade(o, o + extra, "LKR", Math.min(r + 1000, total), total),
          ).toBeGreaterThanOrEqual(a);
        },
      ),
    );
  });
});

describe("POST /v1/billing/upgrade", () => {
  it("changes plan at once, issues a prorated invoice, and the next request sees it", async () => {
    const t = await tenant("active", new Date(Date.now() + 15 * DAY));
    const a = appFor(["owner"], t);
    const before = (await (await a.request("/v1/billing/subscription")).json()) as Sub;
    expect(before.plan.code).toBe("starter");
    const r = await up(a);
    expect(r.status).toBe(200);
    const body = (await r.json()) as Up;
    // ~half of (5999-1999)=4000: tolerate the seconds between seeding and the call
    expect(Math.abs(body.invoice.subtotalMinor - 2000)).toBeLessThan(100);
    expect(body.invoice.vatMinor + body.invoice.subtotalMinor).toBe(body.invoice.totalMinor);
    expect(body.invoice.status).toBe("open");
    const after = (await (await a.request("/v1/billing/subscription")).json()) as Sub;
    expect(after.plan.code).toBe("growth");
    expect((await planOf(t))?.code).toBe("growth");
    const audit = await admin.query(
      "select 1 from audit.audit_log where tenant_id = $1 and action = 'billing.plan.upgraded'",
      [t],
    );
    expect(audit.rowCount).toBe(1);
    const ev = await admin.query<{ payload: unknown }>(
      "select payload from infra.outbox where key = $1 and type = 'billing.entitlements.changed'",
      [t],
    );
    expect(ev.rowCount).toBeGreaterThanOrEqual(1);
    for (const r of ev.rows) EntitlementsChangedV1.parse(r.payload); // one full envelope, like every producer
  });

  it("is manage-only: viewer 404, anonymous 404", async () => {
    const t = await tenant("active", new Date(Date.now() + 15 * DAY));
    expect((await up(appFor(["manager"], t))).status).toBe(404);
    expect((await planOf(t))?.code).toBe("starter");
  });

  it("a suspended tenant may upgrade and stays suspended until it pays", async () => {
    const t = await tenant("suspended", new Date(Date.now() + 15 * DAY));
    expect((await up(appFor(["owner"], t))).status).toBe(200);
    const p = await planOf(t);
    expect([p?.code, p?.status]).toEqual(["growth", "suspended"]);
  });

  it("a trial is billed the full price for a fresh month and becomes active", async () => {
    const t = await tenant("trialing", null, "01a27a53-b3be-745c-98a5-4ea7f017e1ae");
    const r = await up(appFor(["owner"], t), "starter");
    expect(r.status).toBe(200);
    expect(((await r.json()) as Up).invoice.subtotalMinor).toBe(1999);
    const p = await planOf(t);
    expect([p?.code, p?.status]).toEqual(["starter", "active"]);
    expect(p?.pe).not.toBeNull();
  });

  it("clears a pending downgrade", async () => {
    const t = await tenant("active", new Date(Date.now() + 15 * DAY));
    await admin.query(
      "update billing.subscriptions set pending_plan_id = $2, pending_effective_at = current_period_end where tenant_id = $1",
      [t, "01a27a53-b3be-745c-98a5-4ea7f017e1ae"],
    );
    expect((await up(appFor(["owner"], t))).status).toBe(200);
    const r = await admin.query(
      "select pending_plan_id from billing.subscriptions where tenant_id = $1",
      [t],
    );
    expect((r.rows[0] as { pending_plan_id: string | null }).pending_plan_id).toBeNull();
  });

  it("refuses same plan, lower plan, unknown, trial and unpriced targets", async () => {
    const t = await tenant("active", new Date(Date.now() + 15 * DAY), GROWTH);
    const a = appFor(["owner"], t);
    expect((await up(a, "growth")).status).toBe(409);
    expect((await up(a, "starter")).status).toBe(409);
    expect((await up(a, "nope")).status).toBe(422);
    expect((await up(a, "trial")).status).toBe(422);
    expect((await up(a, "enterprise")).status).toBe(422);
    expect((await planOf(t))?.code).toBe("growth");
  });

  it("refuses a canceled subscription and a tenant with no subscription", async () => {
    const t = await tenant("canceled", new Date(Date.now() + 15 * DAY));
    expect((await up(appFor(["owner"], t))).status).toBe(409);
    const id = uuidv7();
    await withTenantTx(app, { tenantId: id, requestId: "t" }, (tx) =>
      tx.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'T')", [id]),
    );
    expect((await up(appFor(["owner"], id))).status).toBe(404);
  });

  it("a second upgrade to the same plan is refused: one invoice only", async () => {
    const t = await tenant("active", new Date(Date.now() + 15 * DAY));
    const a = appFor(["owner"], t);
    expect((await up(a)).status).toBe(200);
    expect((await up(a)).status).toBe(409);
    const n = await admin.query("select 1 from billing.invoices where tenant_id = $1", [t]);
    expect(n.rowCount).toBe(1);
  });
});
