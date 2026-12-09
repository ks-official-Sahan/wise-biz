import { generateKeyPair } from "@wise-biz/crypto";
import { signRequest } from "@wise-biz/http-signatures";
import { describe, expect, it } from "vitest";

import { LIMITS } from "../src/kernel/auth/index.ts";

import { build } from "./helpers.ts";

import type { KernelRedis } from "../src/kernel/auth/index.ts";
import type pg from "pg";

const PATH = "/v1/customers/lookup";

/** In-memory KernelRedis: real fixed-window hit, and claim for the device nonces. */
function memoryRedis(): KernelRedis {
  const store = new Map<string, string>();
  const counts = new Map<string, number>();
  return {
    get: (k) => Promise.resolve(store.get(k) ?? null),
    set: (k, v) => {
      store.set(k, v);
      return Promise.resolve();
    },
    hit: (k, windowMs) => {
      const n = (counts.get(k) ?? 0) + 1;
      counts.set(k, n);
      return Promise.resolve({ count: n, ttlMs: windowMs });
    },
    claim: (k) => {
      if (store.has(k)) return Promise.resolve(false);
      store.set(k, "1");
      return Promise.resolve(true);
    },
  };
}

/** The device lookup only: deviceAuth reads one row of devices.devices, nothing else is reached before the limiter. */
function devicePool(devices: Map<string, { keys: ReturnType<typeof generateKeyPair> }>): pg.Pool {
  const client = {
    on: () => undefined,
    off: () => undefined,
    release: () => undefined,
    query: (sql: string, params: unknown[] = []) => {
      if (sql.includes("devices.devices")) {
        const d = devices.get(String(params[0]));
        return Promise.resolve({
          rows:
            d === undefined
              ? []
              : [
                  {
                    tenant_id: "t",
                    branch_id: "b",
                    status: "active",
                    public_key: Buffer.from(d.keys.publicKey),
                  },
                ],
        });
      }
      return Promise.resolve({ rows: [] });
    },
  };
  return { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
}

describe("customer lookup rate limit (per device)", () => {
  it("the 31st lookup from one terminal is 429; another terminal is still allowed", async () => {
    const limit = LIMITS.customerLookupPerDevice.limit;
    const devices = new Map([
      ["01900000-0000-7000-8000-00000000d001", { keys: generateKeyPair() }],
      ["01900000-0000-7000-8000-00000000d002", { keys: generateKeyPair() }],
    ]);
    const { app } = build({ pool: devicePool(devices), kernelRedis: memoryRedis() });
    const call = (deviceId: string) => {
      const text = JSON.stringify({ phone: "+15550000000" });
      const device = devices.get(deviceId);
      if (device === undefined) throw new Error("unknown test device");
      const headers = signRequest({
        method: "POST",
        path: PATH,
        body: text,
        deviceId,
        secretKey: device.keys.secretKey,
        now: Math.floor(Date.now() / 1000),
      });
      return app.request(PATH, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: text,
      });
    };
    const [a, b] = [...devices.keys()] as [string, string];
    // No customers module is mounted here: a request the limiter lets through reaches the router and gets 404.
    for (let i = 0; i < limit; i++) expect((await call(a)).status).toBe(404);
    const blocked = await call(a);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).not.toBeNull();
    expect((await call(b)).status).toBe(404);
  });
});
