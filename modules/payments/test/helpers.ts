import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { openEntitlements, policyMiddleware } from "@wise-biz/module-kit";
import { createSimulator } from "@wise-biz/payments-adapters/simulator";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";

import { createPayments } from "../src/index.ts";

import type { OrderPaymentPort, PaymentsDeps } from "../src/index.ts";
import type { AppEnv } from "@wise-biz/module-kit";
import type { Simulator, SignedWebhook } from "@wise-biz/payments-adapters/simulator";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");
export const ids = { uuidv7 };
export const clock = { now: () => Date.now() };

export interface Fixture {
  pool: pg.Pool;
  worker: pg.Pool;
  admin: pg.Pool;
  migrator: pg.Pool;
  drop: () => Promise<void>;
}

export async function setup(): Promise<Fixture> {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: join(root, "infra", "migrations") },
    { module: "audit", dir: join(root, "audit", "migrations") },
    { module: "payments", dir: join(root, "payments", "migrations") },
  ]);
  const f = {
    pool: createPool(db.url("app")),
    worker: createPool(db.url("worker")),
    admin: createPool(db.url("admin")),
    migrator: createPool(db.url("migrator")),
  };
  return {
    ...f,
    drop: async () => {
      await Promise.all(Object.values(f).map((p) => p.end()));
      await db.drop();
    },
  };
}

export const newSim = (): Simulator =>
  createSimulator({ secret: "x".repeat(32), baseUrl: "http://sim.test" });

export interface FakeOrders extends OrderPaymentPort {
  calls: unknown[];
  due: { currency: string; dueMinor: number; open: boolean } | null;
  accept: boolean;
}
export function fakeOrders(): FakeOrders {
  const o: FakeOrders = {
    calls: [],
    due: { currency: "USD", dueMinor: 5000, open: true },
    accept: true,
    balanceDue: () => Promise.resolve(o.due),
    recordGatewayPayment: (_tx, input) => {
      o.calls.push(input);
      return Promise.resolve(o.accept ? { accepted: true } : { accepted: false, reason: "closed" });
    },
  };
  return o;
}

export function appFor(
  pool: pg.Pool,
  deps: PaymentsDeps,
  opts: {
    tenantId?: string;
    roles?: string[];
    device?: { deviceId: string; tenantId: string };
  } = {},
): OpenAPIHono<AppEnv> {
  const { module: mod } = createPayments(deps);
  const matrix = matrixFromRows(createCatalog(mod.permissions), [
    { role: "owner", permission: "payments:read" },
    { role: "owner", permission: "payments:write" },
    { role: "owner", permission: "payments:refund" },
    { role: "reader", permission: "payments:read" },
  ]);
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (r) => {
      if (!r.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  const userId = uuidv7();
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    if (opts.tenantId !== undefined) {
      c.set("auth", {
        kind: "user",
        userId,
        sessionId: "01900000-0000-7000-8000-0000000000aa",
        tenantId: opts.tenantId,
        roles: opts.roles ?? ["owner"],
        branchScope: "all",
        permissionsVersion: 1,
      });
    } else c.set("auth", { kind: "anonymous" });
    if (opts.device !== undefined)
      c.set("device", { ...opts.device, branchId: uuidv7(), status: "active" });
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  app.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  mod.routes(app, { pool, clock, ids, entitlements: openEntitlements });
  return app;
}

export const post = (
  app: OpenAPIHono<AppEnv>,
  path: string,
  body: unknown,
  key = `k-${uuidv7()}`,
) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });

export const hook = (app: OpenAPIHono<AppEnv>, provider: string, w: SignedWebhook) =>
  app.request(`/v1/payments/webhooks/${provider}`, {
    method: "POST",
    headers: w.headers,
    body: w.body,
  });
