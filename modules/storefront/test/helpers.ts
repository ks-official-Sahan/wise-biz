import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware, openEntitlements } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";

import { createStorefrontModule } from "../src/index.ts";

import type { StorefrontPorts } from "../src/index.ts";
import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

export const migrationsDir = join(import.meta.dirname, "..", "migrations");
const infraDir = join(import.meta.dirname, "..", "..", "infra", "migrations");
const auditDir = join(import.meta.dirname, "..", "..", "audit", "migrations");

export const clock = { now: () => Date.UTC(2026, 0, 1) };
export const ids = { uuidv7 };
export const BASE = "shop.test";

export interface Fixture {
  pool: pg.Pool;
  /** Superuser pool for test-side inspection and fixups (bypasses RLS). */
  admin: pg.Pool;
  drop: () => Promise<void>;
}

export async function setup(): Promise<Fixture> {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: infraDir },
    { module: "audit", dir: auditDir },
    { module: "storefront", dir: migrationsDir },
  ]);
  const pool = createPool(db.url("app"));
  const admin = createPool(db.url("admin"));
  return {
    pool,
    admin,
    drop: async () => {
      await pool.end();
      await admin.end();
      await db.drop();
    },
  };
}

export const emptyPorts: StorefrontPorts = {
  store: () => Promise.resolve({ name: "Shop", currency: "USD", theme: null }),
  categories: () => Promise.resolve([]),
  products: () => Promise.resolve({ products: [], next: null }),
  product: () => Promise.resolve(undefined),
  search: () => Promise.resolve([]),
  prices: () => Promise.resolve(new Map()),
  stock: () => Promise.resolve(new Map()),
  ordersByDay: () => Promise.resolve([]),
  checkoutPriceList: () => Promise.resolve(undefined),
  shopperCustomer: () => Promise.reject(new Error("no shopper port in this test")),
  placeOrder: () => Promise.reject(new Error("no order port in this test")),
  order: () => Promise.resolve(undefined),
  openPayment: () => Promise.reject(new Error("no payment port in this test")),
  paymentRedirect: () => Promise.resolve(undefined),
  sendSignInCode: () => Promise.resolve(),
};

/** Test-only HMAC key; real deployments pass a random secret from the environment. */
export const SHOPPER_SECRET = "test-shopper-secret-0123456789abcdef";

/** Mounts the module like apps/api: optional user auth (role) for tenant T, policy, problem errors. */
export function appFor(
  pool: pg.Pool,
  opts: {
    tenantId?: string;
    role?: string;
    ports?: StorefrontPorts;
    clock?: { now(): number };
    /** Plan gate: which feature keys the tenant's plan includes (default: all). */
    plan?: (key: string) => boolean;
  } = {},
): OpenAPIHono<AppEnv> {
  const mod = createStorefrontModule(opts.ports ?? emptyPorts, {
    baseDomain: BASE,
    shopperSecret: SHOPPER_SECRET,
  });
  const matrix = matrixFromRows(createCatalog(mod.permissions), [
    { role: "reader", permission: "storefront:read" },
    { role: "owner", permission: "storefront:read" },
    { role: "owner", permission: "storefront:write" },
  ]);
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (r) => {
      if (!r.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    if (opts.tenantId !== undefined && opts.role !== undefined) {
      c.set("auth", {
        kind: "user",
        userId: uuidv7(),
        sessionId: "01900000-0000-7000-8000-0000000000aa",
        tenantId: opts.tenantId,
        roles: [opts.role],
        branchScope: "all",
        permissionsVersion: 1,
      });
    }
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  app.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  const plan = opts.plan ?? (() => true);
  mod.routes(app, {
    pool,
    clock: opts.clock ?? clock,
    ids,
    entitlements: { ...openEntitlements, isEnabled: (_t, key) => Promise.resolve(plan(key)) },
  });
  return app;
}

/** PUT the site with If-Match: `version` when given (null sends none), else the current one (0 before the first save). */
export async function putSite(
  app: OpenAPIHono<AppEnv>,
  body: unknown,
  version?: number | null,
): Promise<Response> {
  let v = version;
  if (v === undefined) {
    const got = await app.request("/v1/storefront/site");
    v = got.status === 200 ? ((await got.json()) as { version: number }).version : 0;
  }
  return app.request("/v1/storefront/site", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "idempotency-key": `k-${uuidv7()}`,
      ...(v === null ? {} : { "if-match": String(v) }),
    },
    body: JSON.stringify(body),
  });
}
