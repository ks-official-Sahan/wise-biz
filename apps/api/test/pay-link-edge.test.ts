import { describe, expect, it } from "vitest";

import { LIMITS } from "../src/kernel/auth/index.ts";

import { build } from "./helpers.ts";

import type { KernelRedis } from "../src/kernel/auth/index.ts";

/** In-memory KernelRedis with a real fixed-window hit counter. */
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

// No shortlinks module is mounted: a request the edge lets through reaches the router and gets 404.
const PATH = "/p/01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("public pay-link edge (/p/*)", () => {
  it("the 31st press from one address is 429; GET is never limited", async () => {
    const { app } = build({ kernelRedis: memoryRedis() });
    for (let i = 0; i < LIMITS.payLinkPerIp.limit; i++) {
      expect((await app.request(PATH, { method: "POST" })).status).toBe(404);
    }
    const blocked = await app.request(PATH, { method: "POST" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).not.toBeNull();
    expect((await app.request(PATH)).status).toBe(404);
  });

  it("a same-origin form press with a stray cookie passes the CSRF guard", async () => {
    const { app } = build({ kernelRedis: memoryRedis() });
    const res = await app.request(PATH, {
      method: "POST",
      headers: { cookie: "x=1", "sec-fetch-site": "same-origin" },
    });
    expect(res.status).toBe(404);
  });

  it("leaves the page's own CSP alone but keeps HSTS and nosniff", async () => {
    const { app } = build({ kernelRedis: memoryRedis() });
    const res = await app.request(PATH);
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(res.headers.get("strict-transport-security")).toContain("max-age=63072000");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
