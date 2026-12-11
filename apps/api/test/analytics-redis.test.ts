import { createAnalyticsStore } from "@sahan-sac/analytics-kit";
import { uuidv7 } from "@wise-biz/ids";
import { startRedis } from "@wise-biz/testing/containers";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { tenantAnalytics, upstashPipelineAdapter } from "../src/analytics-redis.ts";

import type { PageView } from "@sahan-sac/analytics-kit";
import type { RedisHarness } from "@wise-biz/testing/containers";

const NOW = Date.UTC(2026, 0, 1, 12);
const view = (visitor: string, path: string, referrer: string | null = null): PageView => ({
  visitor,
  path,
  referrer,
  device: "desktop",
  browser: "Safari",
  os: "macOS",
  country: "LK",
});

let harness: RedisHarness;
let client: ReturnType<typeof createClient>;

beforeAll(async () => {
  harness = await startRedis();
  client = createClient({ url: harness.url });
  await client.connect();
});
afterAll(async () => {
  await client.close();
  await harness.stop();
});

describe("upstashPipelineAdapter on a real Redis", () => {
  it("runs analytics-kit end to end: two views, read range 7 gives views 2", async () => {
    const tenant = uuidv7();
    const store = createAnalyticsStore({
      redis: upstashPipelineAdapter(client),
      prefix: `sf:${tenant}:`,
    });
    await store.record(view("v1", "/", "news.example"), NOW);
    await store.record(view("v2", "/"), NOW);

    const s = await store.read(7, NOW);
    expect(s?.totals).toMatchObject({ views: 2, visitors: 2 });
    expect(s?.days.at(-1)).toEqual({ day: "2026-01-01", views: 2, visitors: 2 });
    expect(s?.pages).toEqual([{ label: "/", value: 2 }]);
    expect(s?.referrers).toEqual([{ label: "news.example", value: 1 }]);
    expect(s?.live).toBe(2);
  });

  it("keeps tenants apart: another tenant's prefix reads nothing", async () => {
    const redis = upstashPipelineAdapter(client);
    await createAnalyticsStore({ redis, prefix: `sf:${uuidv7()}:` }).record(view("v1", "/"), NOW);
    const other = await createAnalyticsStore({ redis, prefix: `sf:${uuidv7()}:` }).read(7, NOW);
    expect(other?.totals.views).toBe(0);
  });

  it("the daily visitor id is a stable 16-hex id for the same inputs", async () => {
    const store = createAnalyticsStore({
      redis: upstashPipelineAdapter(client),
      prefix: `sf:${uuidv7()}:`,
    });
    const a = await store.visitorId("203.0.113.7", "Mozilla/5.0 Safari", NOW);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await store.visitorId("203.0.113.7", "Mozilla/5.0 Safari", NOW)).toBe(a);
  });
});

describe("tenantAnalytics", () => {
  it("returns one store per tenant and evicts the least recently used past 1000", () => {
    const stores = tenantAnalytics(null);
    const first = stores("t-0");
    const second = stores("t-1");
    expect(stores("t-0")).toBe(first);
    for (let i = 2; i < 1000; i++) stores(`t-${String(i)}`);
    // t-0 was touched last, so t-1 is the oldest: the 1001st tenant evicts it.
    expect(stores("t-0")).toBe(first);
    stores("t-new");
    expect(stores("t-0")).toBe(first);
    expect(stores("t-1")).not.toBe(second);
  });
});
