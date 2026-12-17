/* eslint-disable @typescript-eslint/no-explicit-any -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import {
  commitReservations,
  ensureInventoryPartitions,
  recordMovements,
  releaseReservations,
  reserve,
} from "@wise-biz/module-inventory";
import { openEntitlements, policyMiddleware } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";

import { createOrders } from "../src/index.ts";

import type { OrdersDeps } from "../src/index.ts";
import type { AppEnv } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");

export const T1 = uuidv7();
export const T2 = uuidv7();
export const USER = uuidv7();
export const BRANCH = uuidv7();
export const LOC = uuidv7();
export const PRICE_LIST = uuidv7();
export const CUSTOMER = uuidv7();
export const ADDRESS = uuidv7();
export const VARIANT_A = uuidv7();
export const VARIANT_B = uuidv7();

/** Unit prices the fake pricing port serves. Tests change them to prove a quote froze its price. */
export const prices = new Map<string, number>([
  [VARIANT_A, 1000],
  [VARIANT_B, 250],
]);

/** Stand-in for the pricing module: list price x qty, 10 % tax on top, half up. The real engine is tested in pricing. */
const pricing: OrdersDeps["pricing"] = {
  quote: (_tx, _tenant, input) => {
    const lines = input.lines.map((l) => {
      const unit = prices.get(l.variantId);
      if (unit === undefined) {
        throw new DomainError("VALIDATION_FAILED", "No price", {
          fieldErrors: [{ path: "lines", message: "No price." }],
        });
      }
      const base = Math.round(unit * Number(l.qty));
      const tax = Math.round(base * 0.1);
      return {
        id: l.id,
        variantId: l.variantId,
        qty: l.qty,
        unitPriceMinor: unit,
        baseMinor: base,
        amountMinor: base,
        taxMinor: tax,
        totalMinor: base + tax,
      };
    });
    return Promise.resolve({ currency: "USD", priceListId: input.priceListId, lines });
  },
};

const refs: OrdersDeps["refs"] = {
  branchExists: (_tx, _t, id) => Promise.resolve(id === BRANCH),
  locationExists: (_tx, _t, id) => Promise.resolve(id === LOC),
};

/** The real inventory functions, as apps/api wires them. */
export const inventory: OrdersDeps["inventory"] = {
  reserve,
  releaseReservations,
  commitReservations,
};

/** Fixed letterhead and names: the real port reads tenancy and catalog tables, wired in apps/api. */
export const docs: OrdersDeps["docs"] = {
  letterhead: () => Promise.resolve({ businessName: "Corner Shop", branchName: "Main St" }),
  variantNames: (_tx, _t, ids) =>
    Promise.resolve(new Map(ids.map((id) => [id, `Item ${id.slice(-4)}`]))),
};

/** Operator grants by user id (the tenancy stand-in): a user may do what is listed. Tests set them per case. */
export const grants = new Map<string, Set<string>>();
const operators: OrdersDeps["operators"] = {
  can: (_tx, _t, userId, permission) =>
    Promise.resolve(grants.get(userId)?.has(permission) ?? false),
};

/** Completed sales by id, with their branch (the sales stand-in). Tests add the sale a redeem names. */
export const salesById = new Map<string, string>();
const sales: OrdersDeps["sales"] = {
  saleBranch: (_tx, _t, saleId) => Promise.resolve(salesById.get(saleId) ?? null),
};

/** The payments stand-in for cancel: tests set what the gateway takes back next; every call is kept. */
export const gatewayRefundsFake = {
  next: { card: 0, transfer: 0 },
  calls: [] as { tenantId: string; userId: string; orderId: string; amountMinor: number }[],
};
const gatewayRefunds: OrdersDeps["gatewayRefunds"] = {
  refund: (_tx, t, req) => {
    gatewayRefundsFake.calls.push({ tenantId: t.tenantId, userId: t.userId, ...req });
    const out = gatewayRefundsFake.next;
    gatewayRefundsFake.next = { card: 0, transfer: 0 };
    return Promise.resolve(out);
  },
};

const built = createOrders({ inventory, pricing, refs, docs, operators, sales, gatewayRefunds });
export const orders = built.module;
/** The till's entry points (what sync calls), with the same rules as the console routes. */
export const terminal = built.terminal;
export const storefront = built.storefront;
export const paymentsPort = built.payments;
export const FULFILLER = uuidv7();
export const SELLER = uuidv7();
export const TERMINAL = uuidv7();
export const OTHER_BRANCH = uuidv7();

const matrix = matrixFromRows(createCatalog(orders.permissions), [
  { role: "reader", permission: "orders:read" },
  { role: "clerk", permission: "orders:read" },
  { role: "clerk", permission: "orders:write" },
  { role: "clerk", permission: "orders:fulfil" },
]);

export interface Harness {
  db: TestDatabase;
  pool: pg.Pool;
  admin: pg.Pool;
  worker: pg.Pool;
  close(): Promise<void>;
}

export async function harness(): Promise<Harness> {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "inventory", dir: dir("inventory") },
    { module: "orders", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  const pool = createPool(db.url("app"), { max: 30 });
  const admin = createPool(db.url("admin"));
  const worker = createPool(db.url("worker"));
  await ensureInventoryPartitions(worker);
  return {
    db,
    pool,
    admin,
    worker,
    close: async () => {
      await Promise.all([pool.end(), admin.end(), worker.end()]);
      await db.drop();
    },
  };
}

export function appFor(h: Harness, tenant: string, role: string) {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (res) => {
      if (!res.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    c.set("auth", {
      kind: "user",
      userId: USER,
      sessionId: "01900000-0000-7000-8000-0000000000aa",
      tenantId: tenant,
      roles: [role],
      branchScope: "all",
      permissionsVersion: 1,
    });
    c.set("logger", { info: () => undefined } as never);
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  orders.routes(app, {
    pool: h.pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: openEntitlements,
  });
  app.onError((err, c) => {
    const problem = toProblem(err, "req-12345678");
    return c.json(problem, problem.status as 404);
  });
  return app;
}

export type App = ReturnType<typeof appFor>;

export async function call(
  app: App,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await app.request(`/v1/orders${path}`, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json()) as Record<string, any>;
  return { status: res.status, body: json };
}

export const ctxFor = (tenantId: string) => ({
  tenant: { tenantId, requestId: "test" },
  userId: USER,
  requestId: "test",
  now: new Date(),
  ids: { uuidv7 },
});

/** Seed stock the way receiving does: a signed `receive` movement in the ledger. */
export async function seedStock(h: Harness, tenantId: string, variantId: string, qty: string) {
  await withTenantTx(h.pool, { tenantId, requestId: "seed" }, (tx) =>
    recordMovements(
      tx,
      ctxFor(tenantId),
      { type: "receive", id: uuidv7(), occurredAt: new Date() },
      [{ locationId: LOC, variantId, qty, reason: "receive", sourceLine: 1 }],
    ),
  );
}

/** A POS sale, as the sales module writes it. */
export async function posSale(h: Harness, tenantId: string, variantId: string, qty: string) {
  await withTenantTx(h.pool, { tenantId, requestId: "pos" }, (tx) =>
    recordMovements(tx, ctxFor(tenantId), { type: "sale", id: uuidv7(), occurredAt: new Date() }, [
      { locationId: LOC, variantId, qty: `-${qty}`, reason: "sale", sourceLine: 1 },
    ]),
  );
}

export async function balance(h: Harness, tenantId: string, variantId: string) {
  const r = await h.admin.query<{ qty: string; reserved: string }>(
    `select coalesce(sum(qty), 0)::text as qty, coalesce(sum(reserved), 0)::text as reserved
       from inventory.stock_balances where tenant_id = $1 and location_id = $2 and variant_id = $3`,
    [tenantId, LOC, variantId],
  );
  return { qty: Number(r.rows[0]?.qty ?? 0), reserved: Number(r.rows[0]?.reserved ?? 0) };
}

export const line = (variantId: string, qty = "1") => ({ variantId, qty });
export const orderBody = (over: Record<string, unknown> = {}) => ({
  channel: "counter",
  branchId: BRANCH,
  locationId: LOC,
  priceListId: PRICE_LIST,
  lines: [line(VARIANT_A, "2")],
  ...over,
});
