import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware } from "@wise-biz/module-kit";
import { createSimulator } from "@wise-biz/payments-adapters/simulator";
import { PLATFORM_ADMIN_ROLE, createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createEntitlementStore } from "../src/entitlement-store.ts";
import { createBillingModule, priceInvoice, runDowngrades } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");
const STARTER = "01a27a53-b480-71c7-b114-8d55e19f299a";
const SECRET = "billing-gateway-secret-0123456789abcdef-NEVER-LOG";

let db: Awaited<ReturnType<typeof testDatabase>>;
let app: pg.Pool;
let admin: pg.Pool;
let tmp: string;
const clock = { now: () => Date.now() };
const sim = createSimulator({ secret: SECRET, baseUrl: "http://sim.test/v1/payments/sim" });

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "billing-invoices-"));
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
}, 120_000);

afterAll(async () => {
  await Promise.all([app.end(), admin.end()]);
  await db.drop();
  await rm(tmp, { recursive: true, force: true });
});

async function tenant(status = "active") {
  const id = uuidv7();
  await withTenantTx(app, { tenantId: id, requestId: "t" }, (tx) =>
    tx.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'T')", [id]),
  );
  await admin.query(
    `insert into billing.subscriptions (tenant_id, id, plan_id, status, created_at)
     values ($1, $2, $3, $4, now())`,
    [id, uuidv7(), STARTER, status],
  );
  return id;
}

const billing = createBillingModule({ gateway: { adapter: sim } });
function appFor(roles: string[], tenantId: string | null = null, mod = billing) {
  const a = new OpenAPIHono<AppEnv>();
  const matrix = matrixFromRows(createCatalog(mod.permissions), [
    { role: "owner", permission: "billing:view" },
    { role: "owner", permission: "billing:manage" },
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
const staff = () => appFor([PLATFORM_ADMIN_ROLE]);
const issue = (tenantId: string, a = staff()) =>
  post(a, "/v1/platform/billing/invoices", { tenantId, currency: "LKR", reason: "period" });
const hook = (w: { body: Uint8Array; headers: Record<string, string> }, a = appFor([])) =>
  a.request("/v1/billing/webhooks/simulator", { method: "POST", headers: w.headers, body: w.body });
const subOf = async (t: string) =>
  (
    await admin.query<{ status: string; payment_due_at: Date | null }>(
      "select status, payment_due_at from billing.subscriptions where tenant_id = $1",
      [t],
    )
  ).rows[0];

describe("pricing", () => {
  it("VAT in minor units, rounded once by @wise-biz/money (half-even)", () => {
    // 1999 * 18% = 359.82 -> 360
    expect(priceInvoice(1999, "LKR", 1800)).toEqual({
      subtotalMinor: 1999,
      vatMinor: 360,
      totalMinor: 2359,
    });
    // 25 * 10% = 2.5 -> 2 (half-even), not 3
    expect(priceInvoice(25, "USD", 1000).vatMinor).toBe(2);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e9 }), fc.integer({ min: 0, max: 5000 }), (n, bps) => {
        const p = priceInvoice(n, "LKR", bps);
        expect(Number.isInteger(p.vatMinor)).toBe(true);
        expect(p.totalMinor).toBe(n + p.vatMinor);
        expect(Math.abs(p.vatMinor - (n * bps) / 10_000)).toBeLessThanOrEqual(0.5);
      }),
    );
  });
});

describe("gapless number", () => {
  it("20 parallel issues give numbers 1..20, no gaps or duplicates", async () => {
    const tenants = await Promise.all(Array.from({ length: 20 }, () => tenant()));
    const rs = await Promise.all(tenants.map(async (t) => issue(t)));
    expect(rs.map((r) => r.status)).toEqual(Array(20).fill(201));
    const n = (
      await admin.query<{ number: string }>("select number from billing.invoices order by number")
    ).rows.map((r) => Number(r.number));
    expect(n).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  }, 60_000);

  it("a rolled-back issue gives its number back", async () => {
    const before = Number(
      (await admin.query<{ n: string }>("select last_number as n from billing.invoice_counter"))
        .rows[0]?.n,
    );
    const bad = await post(staff(), "/v1/platform/billing/invoices", {
      tenantId: await tenant(),
      currency: "USD", // no USD price: refused before the number is taken
      reason: "x",
    });
    expect(bad.status).toBe(422);
    const t = await tenant();
    await admin.query(
      "alter table billing.invoices add constraint boom check (total_minor <> 2359 or false) not valid",
    );
    expect((await issue(t)).status).toBeGreaterThanOrEqual(400);
    await admin.query("alter table billing.invoices drop constraint boom");
    const after = Number(
      (await admin.query<{ n: string }>("select last_number as n from billing.invoice_counter"))
        .rows[0]?.n,
    );
    expect(after).toBe(before);
  });
});

describe("pay link", () => {
  it("confirmation marks paid and restores a suspended tenant to active", async () => {
    const t = await tenant();
    const r = await issue(t);
    const inv = (await r.json()) as {
      id: string;
      totalMinor: number;
      status: string;
      dueAt: string;
    };
    expect(inv.totalMinor).toBe(2359);
    expect((await subOf(t))?.payment_due_at?.toISOString()).toBe(inv.dueAt);
    // Unpaid and ignored: the lifecycle job took the tenant to suspended.
    await admin.query(
      "update billing.subscriptions set status = 'suspended', status_since = now() where tenant_id = $1",
      [t],
    );

    const owner = appFor(["owner"], t);
    const pay = await post(owner, "/v1/billing/invoices/pay", { invoiceId: inv.id });
    expect(pay.status).toBe(200); // allowSuspended: a suspended tenant can still pay
    const { url } = (await pay.json()) as { url: string };
    expect(url).toContain("http://sim.test/");
    const again = (await (
      await post(owner, "/v1/billing/invoices/pay", { invoiceId: inv.id })
    ).json()) as { url: string };
    expect(again.url).toBe(url);

    const ref =
      (
        await admin.query<{ provider_ref: string }>(
          "select provider_ref from billing.invoices where id = $1",
          [inv.id],
        )
      ).rows[0]?.provider_ref ?? "";
    const w = await sim.complete(ref, "approve");
    expect((await hook(w)).status).toBe(200);
    expect((await hook(w)).status).toBe(200); // redelivery: no-op

    const s = await subOf(t);
    expect(s?.status).toBe("active");
    expect(s?.payment_due_at).toBeNull();
    const got = (await (await owner.request(`/v1/billing/invoices/${inv.id}`)).json()) as {
      status: string;
      paidVia: string;
    };
    expect(got).toMatchObject({ status: "paid", paidVia: "pay_link" });
    const ev = (
      await admin.query<{ type: string }>(
        "select type from infra.outbox where tenant_id = $1 order by id",
        [t],
      )
    ).rows.map((x) => x.type);
    expect(ev).toEqual(
      expect.arrayContaining([
        "billing.invoice.issued",
        "billing.invoice.paid",
        "billing.subscription.changed",
      ]),
    );
    expect(ev.filter((x) => x === "billing.invoice.paid")).toHaveLength(1);
    const audit = (
      await admin.query<{ action: string }>(
        "select action from audit.audit_log where tenant_id = $1",
        [t],
      )
    ).rows.map((x) => x.action);
    expect(audit).toEqual(
      expect.arrayContaining(["billing.invoice.paid", "billing.subscription.status_changed"]),
    );
  });

  it("another tenant cannot see or pay this invoice", async () => {
    const t = await tenant();
    const inv = (await (await issue(t)).json()) as { id: string };
    const other = appFor(["owner"], await tenant());
    expect((await other.request(`/v1/billing/invoices/${inv.id}`)).status).toBe(404);
    expect((await post(other, "/v1/billing/invoices/pay", { invoiceId: inv.id })).status).toBe(404);
  });
});

describe("mark paid", () => {
  it("is platform-only (404 otherwise) and audited", async () => {
    const t = await tenant();
    const inv = (await (await issue(t)).json()) as { id: string };
    const body = { tenantId: t, invoiceId: inv.id, reference: "BANK-REF-77", reason: "slip seen" };
    const path = "/v1/platform/billing/invoices/mark-paid";
    expect((await post(appFor(["owner"], t), path, body)).status).toBe(404);
    expect((await post(appFor([]), path, body)).status).toBe(404);
    expect((await subOf(t))?.payment_due_at).not.toBeNull();

    expect((await post(staff(), path, body)).status).toBe(200);
    const row = (
      await admin.query<{ status: string; paid_via: string; paid_ref: string }>(
        "select status, paid_via, paid_ref from billing.invoices where id = $1",
        [inv.id],
      )
    ).rows[0];
    expect(row).toEqual({ status: "paid", paid_via: "bank_transfer", paid_ref: "BANK-REF-77" });
    expect((await subOf(t))?.payment_due_at).toBeNull();
    const a = (
      await admin.query<{ action: string; reason: string | null }>(
        "select action, reason from audit.audit_log where tenant_id = $1 and action = 'billing.invoice.paid'",
        [t],
      )
    ).rows;
    expect(a).toEqual([{ action: "billing.invoice.paid", reason: "slip seen" }]);
    // Second mark: no second payment event.
    expect((await post(staff(), path, body)).status).toBe(200);
    const paid = await admin.query(
      "select 1 from infra.outbox where tenant_id = $1 and type = 'billing.invoice.paid'",
      [t],
    );
    expect(paid.rowCount).toBe(1);
  });
});

describe("gateway credentials", () => {
  it("are params (min 32), and a bad signature is rejected without logging the secret", async () => {
    const out: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((c) => (out.push(String(c)), true));
    const bad = createSimulator({
      secret: "x".repeat(40),
      baseUrl: "http://sim.test/v1/payments/sim",
    });
    const t = await tenant();
    const inv = (await (await issue(t)).json()) as { id: string };
    await post(appFor(["owner"], t), "/v1/billing/invoices/pay", { invoiceId: inv.id });
    const ref =
      (
        await admin.query<{ provider_ref: string }>(
          "select provider_ref from billing.invoices where id = $1",
          [inv.id],
        )
      ).rows[0]?.provider_ref ?? "";
    const forged = await bad.complete(ref, "approve").catch(() => undefined);
    const w = forged ?? { body: new TextEncoder().encode("{}"), headers: {} };
    const res = await hook(w);
    spy.mockRestore();
    expect(res.status).toBe(400);
    expect(out.join("")).not.toContain(SECRET);
    expect((await subOf(t))?.payment_due_at).not.toBeNull();
  });
});

describe("invoice list, pay and webhook error branches", () => {
  interface Ev {
    type: string;
    providerRef: string;
    currency: string;
    amountMinor: number;
  }
  let next: Ev | undefined;
  let redirect: string | undefined = undefined;
  const stub = {
    provider: "simulator",
    createIntent: () => Promise.resolve({ providerRef: `ref-${uuidv7()}`, redirectUrl: redirect }),
    parseWebhook: () => Promise.resolve(next),
  };
  const mod = createBillingModule({ gateway: { adapter: stub as never } });
  const noGw = createBillingModule();
  const hookStub = () =>
    appFor([], null, mod).request("/v1/billing/webhooks/simulator", { method: "POST", body: "{}" });

  it("lists newest first with a keyset cursor, rejects a bad query", async () => {
    const t = await tenant();
    for (let i = 0; i < 3; i++) await issue(t);
    const a = appFor(["owner"], t);
    const p1 = (await (await a.request("/v1/billing/invoices?limit=2")).json()) as {
      items: { number: number }[];
      nextCursor: string | null;
    };
    expect(p1.items).toHaveLength(2);
    expect(Buffer.from(String(p1.nextCursor), "base64url").toString()).toBe(
      String(p1.items[1]?.number),
    );
    const p2 = (await (
      await a.request(`/v1/billing/invoices?limit=2&after=${String(p1.nextCursor)}`)
    ).json()) as { items: unknown[]; nextCursor: string | null };
    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    expect((await a.request("/v1/billing/invoices?limit=0")).status).toBe(422);
    expect((await a.request("/v1/billing/invoices?limit=201")).status).toBe(422);
    for (const bad of [
      "!!",
      Buffer.from("1; drop").toString("base64url"),
      Buffer.from("-1").toString("base64url"),
    ])
      expect((await a.request(`/v1/billing/invoices?after=${bad}`)).status).toBe(422);
  });

  it("pay: no gateway 409, unknown invoice 404, paid 409, gateway without a page 409", async () => {
    const t = await tenant();
    const inv = (await (await issue(t)).json()) as { id: string };
    expect(
      (await post(appFor(["owner"], t, noGw), "/v1/billing/invoices/pay", { invoiceId: inv.id }))
        .status,
    ).toBe(409);
    const a = appFor(["owner"], t, mod);
    expect((await post(a, "/v1/billing/invoices/pay", { invoiceId: uuidv7() })).status).toBe(404);
    expect((await post(a, "/v1/billing/invoices/pay", { invoiceId: inv.id })).status).toBe(409);
    redirect = "http://x.test/p";
    expect((await post(a, "/v1/billing/invoices/pay", { invoiceId: inv.id })).status).toBe(200);
    await post(staff(), "/v1/platform/billing/invoices/mark-paid", {
      tenantId: t,
      invoiceId: inv.id,
      reference: "BANK-REF-1",
      reason: "slip",
    });
    expect((await post(a, "/v1/billing/invoices/pay", { invoiceId: inv.id })).status).toBe(409);
  });

  it("webhook: wrong provider 404, other events ack, unknown ref 503, amount mismatch not settled", async () => {
    expect(
      (
        await appFor([], null, mod).request("/v1/billing/webhooks/other", {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(404);
    next = { type: "payment.failed", providerRef: "x", currency: "LKR", amountMinor: 1 };
    expect((await hookStub()).status).toBe(200);
    next = { type: "payment.succeeded", providerRef: "nope", currency: "LKR", amountMinor: 1 };
    expect((await hookStub()).status).toBe(503);

    const t = await tenant();
    const inv = (await (await issue(t)).json()) as { id: string };
    redirect = "http://x.test/p";
    await post(appFor(["owner"], t, mod), "/v1/billing/invoices/pay", { invoiceId: inv.id });
    const row = (
      await admin.query<{ provider_ref: string }>(
        "select provider_ref from billing.invoices where id = $1",
        [inv.id],
      )
    ).rows[0];
    next = {
      type: "payment.succeeded",
      providerRef: row?.provider_ref ?? "",
      currency: "LKR",
      amountMinor: 1,
    };
    expect((await hookStub()).status).toBe(200);
    expect((await subOf(t))?.payment_due_at).not.toBeNull();
  });

  it("a failing scheduled downgrade is logged and retried, not thrown", async () => {
    const t = await tenant();
    await admin.query(
      "update billing.subscriptions set pending_plan_id = $2, pending_effective_at = now() - interval '1 day' where tenant_id = $1",
      [t, STARTER],
    );
    const errors: object[] = [];
    const worker = createPool(db.url("worker"));
    const broken = {
      query: (...a: unknown[]) => (worker.query as (...x: unknown[]) => unknown)(...a),
      connect: () => Promise.reject(new Error("db down")),
    };
    const n = await runDowngrades({
      pool: broken as never,
      ids: { uuidv7 },
      now: () => new Date(),
      logger: { error: (o: object) => void errors.push(o) },
    });
    await worker.end();
    expect(n).toBe(0);
    expect(errors).toHaveLength(1);
  });
});
