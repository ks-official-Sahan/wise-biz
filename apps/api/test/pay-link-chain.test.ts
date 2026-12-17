import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { openEntitlements, policyMiddleware } from "@wise-biz/module-kit";
import { createPayments } from "@wise-biz/module-payments";
import { createPayLinkIssuer, createShortlinks } from "@wise-biz/module-shortlinks";
import { createSimulator } from "@wise-biz/payments-adapters/simulator";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppEnv } from "@wise-biz/module-kit";
import type { OrderPaymentPort } from "@wise-biz/module-payments";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/**
 * The real payments `links` facet behind the real shortlinks pay page, as apps/api wires them: staff create a link,
 * the shopper's GET shows what is due, the POST opens an intent and 303s to the gateway. Orders is a stub port.
 */
const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const BASE = "https://pay.example.test";
const T = uuidv7();

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Pool;
let app: OpenAPIHono<AppEnv>;

const orders: OrderPaymentPort = {
  balanceDue: () => Promise.resolve({ currency: "USD", dueMinor: 5000, open: true }),
  recordGatewayPayment: () => Promise.resolve({ accepted: true }),
};

beforeAll(async () => {
  db = await testDatabase();
  await migrate(
    db.url("migrator"),
    ["infra", "audit", "payments", "shortlinks"].map((module) => ({
      module,
      dir: join(modulesDir, module, "migrations"),
    })),
  );
  pool = createPool(db.url("app"));
  admin = createPool(db.url("admin"));
  const payments = createPayments({
    gateway: createSimulator({ secret: "x".repeat(32), baseUrl: "http://sim.test" }),
    orders,
    payLinks: createPayLinkIssuer(BASE),
  });
  const shortlinks = createShortlinks({ pay: { payments: payments.links, baseUrl: BASE } });
  const matrix = matrixFromRows(createCatalog(payments.module.permissions), [
    { role: "owner", permission: "payments:write" },
  ]);
  app = new OpenAPIHono<AppEnv>({
    defaultHook: (r) => {
      if (!r.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  const userId = uuidv7();
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    c.set("logger", { error: () => undefined } as never);
    c.set(
      "auth",
      c.req.path.startsWith("/v1/")
        ? {
            kind: "user",
            userId,
            sessionId: "01900000-0000-7000-8000-0000000000aa",
            tenantId: T,
            roles: ["owner"],
            branchScope: "all",
            permissionsVersion: 1,
          }
        : { kind: "anonymous" },
    );
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  app.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  const deps = {
    pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: openEntitlements,
  };
  payments.module.routes(app, deps);
  shortlinks.routes(app, deps);
});
afterAll(async () => {
  await pool.end();
  await admin.end();
  await db.drop();
});

async function createLink(body: Record<string, unknown>): Promise<string> {
  const r = await app.request("/v1/payments/links", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
    body: JSON.stringify(body),
  });
  expect(r.status).toBe(201);
  const { url } = (await r.json()) as { url: string };
  expect(url.startsWith(`${BASE}/p/`)).toBe(true);
  return new URL(url).pathname;
}

describe("pay link chain (payments links facet + shortlinks page)", () => {
  it("a created link shows the balance, then opens an intent and redirects to the gateway", async () => {
    const orderId = uuidv7();
    const path = await createLink({ orderId });

    const page = await app.request(path);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("50.00");
    const before = await admin.query("select 1 from payments.intents where tenant_id = $1", [T]);
    expect(before.rowCount).toBe(0);

    const go = await app.request(path, { method: "POST" });
    expect(go.status).toBe(303);
    expect(go.headers.get("location")?.startsWith("http://sim.test")).toBe(true);
    const opened = await admin.query<{ amount_minor: string; order_id: string }>(
      "select amount_minor, order_id from payments.intents where tenant_id = $1",
      [T],
    );
    expect(opened.rows).toEqual([{ amount_minor: "5000", order_id: orderId }]);
  });

  it("a part-payment link shows and opens an intent for only its amount", async () => {
    const orderId = uuidv7();
    const path = await createLink({ orderId, amountMinor: 2000 });
    const page = await app.request(path);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("20.00");
    expect((await app.request(path, { method: "POST" })).status).toBe(303);
    const opened = await admin.query<{ amount_minor: string }>(
      "select amount_minor from payments.intents where tenant_id = $1 and order_id = $2",
      [T, orderId],
    );
    expect(opened.rows).toEqual([{ amount_minor: "2000" }]);
  });
});
