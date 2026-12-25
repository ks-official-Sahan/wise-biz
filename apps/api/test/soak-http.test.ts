import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPool, migrate } from "@wise-biz/db";
import { createSyncModule } from "@wise-biz/module-sync";
import { createMemoryStore } from "@wise-biz/storage";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seedSoak } from "../../../scripts/load/soak-seed.mts";
import { createSigner } from "../../../scripts/load/soak-signer-core.mts";
import { createApp } from "../src/app.ts";
import { createSyncPorts } from "../src/sync-ports.ts";

import { baseEnv, headerAuth, okRedis } from "./helpers.ts";

import type { SoakKeys } from "../../../scripts/load/soak-signer-core.mts";
import type { KernelRedis } from "../src/kernel/auth/index.ts";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** The soak path end to end: seed, signer, then the real HTTP app (signature, nonce, rate limit, sync apply). */
const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const stateDir = mkdtempSync(join(tmpdir(), "soak-"));

let db: TestDatabase;
let pool: pg.Pool;
let workerPool: pg.Pool;
let admin: pg.Pool;
let keys: SoakKeys;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(
    db.url("migrator"),
    [
      "infra",
      "audit",
      "tenancy",
      "devices",
      "pricing",
      "inventory",
      "sales",
      "sync",
      "payments",
      "billing",
    ].map((module) => ({ module, dir: join(modulesDir, module, "migrations") })),
  );
  // The roles the seed has on staging: no superuser.
  pool = createPool(db.url("app"));
  workerPool = createPool(db.url("worker"));
  admin = createPool(db.url("admin"));
  keys = await seedSoak({
    env: { SENTRY_ENVIRONMENT: "staging" },
    pool,
    workerPool,
    devices: 3,
    devicesPerBranch: 2,
    variants: 2,
  });
});
afterAll(async () => {
  rmSync(stateDir, { recursive: true, force: true });
  await pool.end();
  await workerPool.end();
  await admin.end();
  await db.drop();
});

const claimed = new Set<string>();
const kernelRedis: KernelRedis = {
  get: () => Promise.resolve(null),
  set: () => Promise.resolve(),
  hit: (_key, windowMs) => Promise.resolve({ count: 1, ttlMs: windowMs }),
  claim: (key) => {
    if (claimed.has(key)) return Promise.resolve(false);
    claimed.add(key);
    return Promise.resolve(true);
  },
};
const unwired = () => Promise.reject(new Error("not wired"));
const app = () =>
  createApp({
    modules: [
      createSyncModule(
        createSyncPorts(
          createMemoryStore(),
          { createFromTerminal: unwired },
          { advance: unwired, complete: unwired, redeemQuote: unwired },
        ),
      ),
    ],
    pool,
    redis: okRedis,
    kernelRedis,
    env: baseEnv,
    auth: headerAuth,
  });

interface Push {
  acks: { status: string; result?: { flags?: string[] }; error?: unknown }[];
  stopped: unknown;
}

describe("soak signer against the real API", () => {
  it("seeds one tenant with a device, open shift and stock for every VU", async () => {
    expect(keys.devices).toHaveLength(3);
    expect(new Set(keys.devices.map((d) => d.branchId)).size).toBe(2);
    const n = async (sql: string) =>
      Number((await admin.query<{ n: string }>(sql, [keys.tenantId])).rows[0]?.n);
    expect(
      await n("select count(*) n from sales.shifts where tenant_id = $1 and status = 'open'"),
    ).toBe(3);
    expect(await n("select count(*) n from inventory.stock_balances where tenant_id = $1")).toBe(4);
    expect(await n("select count(*) n from inventory.stock_movements where tenant_id = $1")).toBe(
      4,
    );
  });

  it("applies signed sales unflagged, replays a resend, survives a signer restart", async () => {
    const api = app();
    const post = async (signed: { headers: Record<string, string>; body: string }) => {
      const res = await api.request("/v1/sync/commands", {
        method: "POST",
        headers: signed.headers,
        body: signed.body,
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Push;
    };
    const before = Number(
      (await admin.query<{ n: string }>("select count(*) n from infra.outbox")).rows[0]?.n,
    );
    let sign = createSigner(keys, stateDir);
    for (const vu of [1, 2, 3]) {
      for (let i = 0; i < 2; i++) {
        const r = await post(sign(vu));
        expect(r.stopped).toBeNull();
        expect(r.acks[0]).toMatchObject({ status: "applied", result: { flags: [] } });
      }
    }
    // The answer was lost: the same sale is sent again and nothing is stored twice.
    expect((await post(sign(1, false))).acks[0]?.status).toBe("replayed");
    // A restarted signer continues each chain from its state directory.
    sign = createSigner(keys, stateDir);
    expect((await post(sign(1))).acks[0]?.status).toBe("applied");

    const sales = await admin.query<{ n: string }>(
      "select count(*) n from sales.sales where tenant_id = $1",
      [keys.tenantId],
    );
    expect(sales.rows[0]?.n).toBe("7");
    const events = await admin.query<{ n: string }>(
      "select count(*) n from infra.outbox where tenant_id = $1 and type like 'sales.%'",
      [keys.tenantId],
    );
    expect(Number(events.rows[0]?.n)).toBeGreaterThanOrEqual(7);
    expect(
      Number((await admin.query<{ n: string }>("select count(*) n from infra.outbox")).rows[0]?.n),
    ).toBeGreaterThan(before);
  });

  it("refuses a second seed of the same tenant", async () => {
    await expect(
      seedSoak({
        env: { SENTRY_ENVIRONMENT: "staging" },
        pool,
        workerPool,
        devices: 1,
        tenantId: keys.tenantId,
      }),
    ).rejects.toThrow(/already exists/);
  });
});
