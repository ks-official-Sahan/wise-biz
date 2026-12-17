import { join } from "node:path";

import { createRoute, z } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { suspendedGuard } from "../src/middleware/suspended.ts";

import { baseEnv, devHeaders, headerAuth, okRedis, TENANT } from "./helpers.ts";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, WbModule } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const GROWTH = "01a27a53-b485-7363-8b2b-f12dcf61b0ec";
const ok = {
  200: {
    description: "ok",
    content: { "application/json": { schema: z.object({ ok: z.boolean() }) } },
  },
};
const route = (method: "get" | "post", path: string) =>
  createRoute({ method, path, responses: ok });

/** Writes that skip runCommand, plus a billing pay route, mounted behind the real kernel. */
const probe: WbModule = defineModule({
  name: "probe",
  migrationsDir: "/tmp/probe/migrations",
  permissions: definePermissions("probe", ["read", "write"]),
  events: [],
  routes(app: OpenAPIHono<AppEnv>) {
    app.openapi(route("post", "/v1/inventory/adjust"), (c) => c.json({ ok: true }, 200));
    app.openapi(route("get", "/v1/inventory/items"), (c) => c.json({ ok: true }, 200));
    app.openapi(route("post", "/v1/billing/invoices/x/pay"), (c) => c.json({ ok: true }, 200));
  },
});

describe("suspendedGuard (unit)", () => {
  const run = async (over: {
    method?: string;
    path?: string;
    tenant?: boolean;
    device?: boolean;
    suspended?: boolean;
  }) => {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", "req-12345678");
      c.set(
        "tenant",
        over.tenant === false ? undefined : { tenantId: TENANT, userId: "u", requestId: "r" },
      );
      if (over.device === true) c.set("device", { deviceId: "d" } as never);
      await next();
    });
    app.use("*", suspendedGuard({ suspended: () => Promise.resolve(over.suspended ?? true) }));
    app.all("*", (c) => c.json({ ok: true }));
    return app.request(over.path ?? "/v1/inventory/adjust", { method: over.method ?? "POST" });
  };

  it("refuses a suspended tenant's write with 402", async () => {
    const r = await run({});
    expect(r.status).toBe(402);
    expect(await r.json()).toMatchObject({ code: "ENTITLEMENT_REQUIRED" });
  });

  it.each([
    ["a GET", { method: "GET" }],
    ["billing", { path: "/v1/billing/invoices/x/pay" }],
    ["auth", { path: "/v1/auth/sign-out" }],
    ["platform", { path: "/v1/platform/tenants" }],
    ["tenant switch", { path: "/v1/tenancy/switch" }],
    ["create business", { path: "/v1/tenancy/tenants" }],
    ["a signed device", { device: true }],
    ["no tenant", { tenant: false }],
    ["a tenant that is not suspended", { suspended: false }],
  ])("lets %s through", async (_n, over) => {
    expect((await run(over)).status).toBe(200);
  });
});

describe("suspended tenant through createApp", () => {
  let db: TestDatabase;
  let pool: pg.Pool;
  let app: OpenAPIHono<AppEnv>;

  beforeAll(async () => {
    db = await testDatabase();
    await migrate(
      db.url("migrator"),
      ["infra", "audit", "tenancy", "billing"].map((module) => ({
        module,
        dir: join(modulesDir, module, "migrations"),
      })),
    );
    pool = createPool(db.url("app"));
    await withTenantTx(pool, { tenantId: TENANT, requestId: "t" }, async (tx) => {
      await tx.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'T')", [TENANT]);
      await tx.query(
        "insert into billing.subscriptions (tenant_id, id, plan_id, status) values ($1, $2, $3, 'suspended')",
        [TENANT, uuidv7(), GROWTH],
      );
    });
    app = createApp({ modules: [probe], pool, redis: okRedis, env: baseEnv, auth: headerAuth });
  }, 120_000);

  afterAll(async () => {
    await pool.end();
    await db.drop();
  });

  const send = (method: string, path: string) =>
    app.request(path, { method, headers: devHeaders({ "content-type": "application/json" }) });

  it("402s a write that bypasses runCommand", async () => {
    expect((await send("POST", "/v1/inventory/adjust")).status).toBe(402);
  });
  it("still reads", async () => {
    expect((await send("GET", "/v1/inventory/items")).status).toBe(200);
  });
  it("still pays an invoice", async () => {
    expect((await send("POST", "/v1/billing/invoices/x/pay")).status).toBe(200);
  });
});
