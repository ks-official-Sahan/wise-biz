import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { SubscriptionDowngradedV1 } from "@wise-biz/contracts";
import { generateKeyPair } from "@wise-biz/crypto";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware, openEntitlements } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDevicesModule, createDowngradeConsumer } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
const T = uuidv7();
const BRANCH = uuidv7();
let max: number | null = 2;

const devicesModule = createDevicesModule({
  branchExists: () => Promise.resolve(true),
  nonces: { claim: () => Promise.resolve(true) },
  pin: {
    pepper: new TextEncoder().encode("test-pepper-test-pepper-test-pepper!"),
    isActiveMember: () => Promise.resolve(true),
  },
});
const matrix = matrixFromRows(createCatalog(devicesModule.permissions), [
  { role: "owner", permission: "devices:manage" },
]);

let admin: pg.Pool;
let pool: pg.Pool;
let worker: pg.Pool;
let drop: () => Promise<void>;
let app: OpenAPIHono<AppEnv>;

beforeAll(async () => {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "devices", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  admin = createPool(db.url("admin"));
  pool = createPool(db.url("app"));
  worker = createPool(db.url("worker"));
  drop = async () => {
    await admin.end();
    await pool.end();
    await worker.end();
    await db.drop();
  };
  app = new OpenAPIHono<AppEnv>({
    defaultHook: (r) => {
      if (!r.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    c.set("auth", {
      kind: "user",
      userId: uuidv7(),
      sessionId: uuidv7(),
      tenantId: T,
      roles: ["owner"],
      branchScope: "all",
      permissionsVersion: 1,
    });
    c.set("logger", { info: () => undefined } as never);
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  app.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 402);
  });
  devicesModule.routes(app, {
    pool,
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
    entitlements: {
      ...openEntitlements,
      isEnabled: () => Promise.resolve(true),
      limit: () => Promise.resolve(max),
    },
  });
});
afterAll(async () => {
  await drop();
});

async function device(status: string) {
  const id = uuidv7();
  await admin.query(
    `insert into devices.devices (id, tenant_id, branch_id, name, platform, app_version, status, public_key, enrolled_by)
     values ($1, $2, $3, 'Till', 'linux', '1.0.0', $4, $5, $6)`,
    [id, T, BRANCH, status, Buffer.from(generateKeyPair().publicKey), uuidv7()],
  );
  return id;
}
const setStatus = async (id: string, status: string) =>
  await app.request(`/v1/devices/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
    body: JSON.stringify({ status }),
  });
const reset = () => admin.query("delete from devices.devices where tenant_id = $1", [T]);
const count = async (status: string) =>
  Number(
    (
      await admin.query<{ n: string }>(
        "select count(*) n from devices.devices where tenant_id = $1 and status = $2",
        [T, status],
      )
    ).rows[0]?.n,
  );

describe("terminals.max", () => {
  it("N concurrent approvals activate exactly max; the rest get LIMIT_REACHED", async () => {
    await reset();
    max = 2;
    const ids = await Promise.all(Array.from({ length: 6 }, () => device("pending")));
    const res = await Promise.all(ids.map((id) => setStatus(id, "active")));
    expect(res.filter((r) => r.status === 200)).toHaveLength(2);
    const refused = res.filter((r) => r.status === 402);
    expect(refused).toHaveLength(4);
    const body = (await refused[0]?.json()) as { code: string; detail: string };
    expect(JSON.stringify(body)).toMatch(/LIMIT_REACHED|limit-reached/);
    expect(JSON.stringify(body)).toMatch(/Upgrade/);
    expect(await count("active")).toBe(2);
    expect(await count("pending")).toBe(4);
  });

  it("counts suspended, not pending; refuses re-activation when over the cap", async () => {
    await reset();
    max = 2;
    await device("active");
    const s = await device("suspended");
    await device("pending");
    const p = await device("pending");
    // 2 counted (active + suspended): a pending approval is over the cap, pending rows themselves did not count.
    expect((await setStatus(p, "active")).status).toBe(402);
    // Re-activating the counted suspended device adds nothing: allowed at the cap.
    expect((await setStatus(s, "active")).status).toBe(200);
    // Tenant downgraded below its use: suspend, lower the cap, re-activation is refused.
    expect((await setStatus(s, "suspended")).status).toBe(200);
    max = 1;
    expect((await setStatus(s, "active")).status).toBe(402);
    expect(await count("suspended")).toBe(1);
  });

  it("unlimited (null) never refuses", async () => {
    await reset();
    max = null;
    const ids = await Promise.all(Array.from({ length: 4 }, () => device("pending")));
    const res = await Promise.all(ids.map((id) => setStatus(id, "active")));
    expect(res.every((r) => r.status === 200)).toBe(true);
  });
});

describe("downgrade", () => {
  it("suspends terminals beyond the new cap (oldest stay), deletes none, and the owner picks within it", async () => {
    await reset();
    max = 4;
    const ids = [
      await device("active"),
      await device("active"),
      await device("active"),
      await device("active"),
    ];
    const payload = SubscriptionDowngradedV1.parse({
      id: uuidv7(),
      type: SubscriptionDowngradedV1.type,
      version: 1,
      source: "workers/billing",
      tenantId: T,
      subject: T,
      time: new Date().toISOString(),
      correlationId: "t",
      actor: { type: "system", id: "billing-downgrade" },
      data: {
        tenantId: T,
        planCode: "starter",
        limits: { branches: null, terminals: 2, users: null },
      },
    });
    const consumer = createDowngradeConsumer({ ids: { uuidv7 }, now: () => new Date() });
    for (let i = 0; i < 2; i += 1)
      // redelivery changes nothing
      await withTenantTx(worker, { tenantId: T, requestId: "t" }, (tx) =>
        consumer.handle({ payload }, { client: tx as unknown as pg.PoolClient }),
      );
    expect(await count("active")).toBe(2);
    expect(await count("suspended")).toBe(2);
    expect(await count("active")).toBe(2);
    expect(
      Number(
        (
          await admin.query<{ n: string }>(
            "select count(*) n from devices.devices where tenant_id = $1",
            [T],
          )
        ).rows[0]?.n,
      ),
    ).toBe(4);

    max = 2;
    const rows = (
      await admin.query<{ id: string; status: string }>(
        "select id, status from devices.devices where tenant_id = $1 order by enrolled_at, id",
        [T],
      )
    ).rows;
    const [keep, , s1, s2] = rows as [
      (typeof rows)[0],
      (typeof rows)[0],
      (typeof rows)[0],
      (typeof rows)[0],
    ];
    expect(ids).toContain(keep.id);
    expect((await setStatus(s1.id, "active")).status).toBe(402); // beyond the cap
    expect((await setStatus(keep.id, "suspended")).status).toBe(200);
    expect((await setStatus(s1.id, "active")).status).toBe(200); // the owner's pick
    expect((await setStatus(s2.id, "active")).status).toBe(402);
  });
});
