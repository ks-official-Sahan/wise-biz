/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { openEntitlements, policyMiddleware } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";

import { createCustomerStatsConsumer } from "../src/consumer.ts";
import { createFieldCrypto } from "../src/crypto/index.ts";
import { createCustomersModule, envKeyWrapper } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
export const USER = uuidv7();
export const kek = randomBytes(32);
export const wrapper = envKeyWrapper(kek);

const customers = createCustomersModule({
  keyWrapper: wrapper,
  refs: { tenantCountry: () => Promise.resolve("LK") },
});
const catalog = createCatalog(customers.permissions);
const matrix = matrixFromRows(catalog, [
  ...(["read", "write", "export", "erase", "merge"] as const).map((p) => ({
    role: "admin",
    permission: `customers:${p}` as const,
  })),
  { role: "viewer", permission: "customers:read" as const },
]);

export interface Env {
  db: TestDatabase;
  app: pg.Pool;
  worker: pg.Pool;
  admin: pg.Pool;
}

export async function setup(): Promise<Env> {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "customers", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  return {
    db,
    app: createPool(db.url("app"), { max: 10 }),
    worker: createPool(db.url("worker"), { max: 6 }),
    admin: createPool(db.url("admin")),
  };
}
export async function teardown(e: Env): Promise<void> {
  await Promise.all([e.app.end(), e.worker.end(), e.admin.end()]);
  await e.db.drop();
}

export function appFor(pool: pg.Pool, tenantId: string, role = "admin") {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (res) => {
      if (!res.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-campaign-test");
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
  customers.routes(app, {
    pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: openEntitlements,
  });
  app.onError((err, c) => {
    const problem = toProblem(err, "req-campaign-test");
    return c.json(problem, problem.status as 404);
  });
  return app;
}
export type App = ReturnType<typeof appFor>;

export async function call(app: App, method: string, path: string, body?: unknown, key?: string) {
  const res = await app.request(`/v1/customers${path}`, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": key ?? `k-${uuidv7()}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text), text };
}

export const mk = async (app: App, b: Record<string, unknown>): Promise<string> => {
  const r = await call(app, "POST", "", b);
  if (r.status !== 201) throw new Error(`create customer failed: ${String(r.status)}`);
  return r.body.id;
};
export const consent = (app: App, id: string, granted: boolean) =>
  call(app, "POST", `/${id}/consents`, { purpose: "marketing_email", granted });

/** Seed an RFM row directly (as the consumer would have). */
export const seedStats = (
  admin: pg.Pool,
  t: string,
  customerId: string,
  s: { lastSaleAt?: Date; count?: number; monetary?: number } = {},
) =>
  admin.query(
    `insert into customers.customer_stats (tenant_id, customer_id, last_sale_at, sale_count, monetary_minor, currency)
     values ($1, $2, $3, $4, $5, 'LKR')`,
    [t, customerId, s.lastSaleAt ?? new Date(), s.count ?? 1, s.monetary ?? 1000],
  );

const consumer = createCustomerStatsConsumer();
const env = (tenantId: string, type: string, data: unknown) => ({
  type,
  payload: { id: uuidv7(), type, version: 1, tenantId, time: new Date().toISOString(), data },
});
export const saleEvent = (
  tenantId: string,
  o: {
    saleId?: string;
    customerId: string | null;
    payable?: number;
    currency?: string;
    at?: string;
  },
) =>
  env(tenantId, "sales.sale.completed", {
    saleId: o.saleId ?? uuidv7(),
    customerId: o.customerId,
    currency: o.currency ?? "LKR",
    completedAt: o.at ?? "2026-03-01T09:59:00.000Z",
    payableMinor: o.payable ?? 1000,
  });
export const voidEvent = (tenantId: string, saleId: string) =>
  env(tenantId, "sales.sale.voided", {
    saleId,
    voidId: uuidv7(),
    payableMinor: 1,
    occurredAt: "2026-03-01T11:00:00.000Z",
  });

/** Deliver an event the way the bus does: one transaction with app.tenant_id set, on the worker role. */
export const deliver = (worker: pg.Pool, e: { type: string; payload: { tenantId: string } }) =>
  withTenantTx(worker, { tenantId: e.payload.tenantId, requestId: "test" }, (tx) =>
    consumer.handle(e, { client: tx as unknown as pg.PoolClient }),
  );

export const workerCrypto = (worker: pg.Pool) => createFieldCrypto(wrapper, worker);
