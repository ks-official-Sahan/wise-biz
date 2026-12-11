import { describe, expect, it, vi } from "vitest";

import {
  cacheTag,
  cloudflarePurger,
  createStorefrontPurgeConsumer,
  PURGE_EVENTS,
} from "../src/index.ts";

import type { CachePurger } from "../src/index.ts";
import type { PoolClient } from "pg";

const T1 = "0192f8c6-0000-7000-8000-0000000000a1";
const T2 = "0192f8c6-0000-7000-8000-0000000000b2";
const ctx = { client: {} as PoolClient };

describe("purge consumer", () => {
  it("listens to catalogue, pricing and site events and purges the event tenant's tag", async () => {
    const purge = vi.fn<CachePurger["purge"]>(() => Promise.resolve());
    const c = createStorefrontPurgeConsumer({ purge });
    expect(c.events).toContain("pricing.price.changed@v1");
    expect(c.events).toContain("storefront.site.updated@v1");
    for (const e of PURGE_EVENTS)
      expect(e).toMatch(/^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*@v1$/);
    expect(c.name).toMatch(/^[a-z][a-z0-9_.-]*$/);
    await c.handle({ tenantId: T1 }, ctx);
    expect(purge).toHaveBeenCalledWith([cacheTag(T1)]);
  });
});

describe("cloudflarePurger", () => {
  const ok = () => Promise.resolve(new Response("{}", { status: 200 }));

  it("coalesces a burst into one call with deduped tags and a bearer token", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(ok);
    const p = cloudflarePurger({ zoneId: "z1", apiToken: "tok", windowMs: 5, fetch });
    await Promise.all([p.purge(["sf:a"]), p.purge(["sf:a", "sf:b"]), p.purge(["sf:b"])]);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://api.cloudflare.com/client/v4/zones/z1/purge_cache");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(init?.body as string)).toEqual({ tags: ["sf:a", "sf:b"] });
  });

  it("splits more than 30 tags into several calls", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(ok);
    const p = cloudflarePurger({ zoneId: "z", apiToken: "t", windowMs: 1, fetch });
    await p.purge(Array.from({ length: 31 }, (_, i) => `sf:${String(i)}`));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("a non-2xx answer rejects every waiter (the bus retries) without leaking the token", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response("no", { status: 403 })),
    );
    const p = cloudflarePurger({ zoneId: "z", apiToken: "secret-token", windowMs: 1, fetch });
    const c = createStorefrontPurgeConsumer(p);
    const results = await Promise.allSettled([
      c.handle({ tenantId: T1 }, ctx),
      c.handle({ tenantId: T2 }, ctx),
    ]);
    for (const r of results) {
      expect(r.status).toBe("rejected");
      expect(String((r as PromiseRejectedResult).reason)).not.toContain("secret-token");
    }
    // The next window starts fresh.
    fetch.mockImplementation(ok);
    await expect(p.purge(["sf:x"])).resolves.toBeUndefined();
  });
});
