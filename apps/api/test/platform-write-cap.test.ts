import { uuidv7 } from "@wise-biz/ids";
import { nodeRedisCap, platformWriteBuckets, takeCost } from "@wise-biz/rate-limit";
import { startRedis } from "@wise-biz/testing/containers";
import { createClient } from "redis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { RedisHarness } from "@wise-biz/testing/containers";

let harness: RedisHarness;
let client: ReturnType<typeof createClient>;

beforeAll(async () => {
  harness = await startRedis();
  client = createClient({ url: harness.url });
  await client.connect();
}, 300_000);
beforeEach(() => client.flushDb());
afterAll(async () => {
  client.destroy();
  await harness.stop();
});

const take = (admin: string, cost = 1) =>
  takeCost(nodeRedisCap(client), platformWriteBuckets(admin), cost, 2000);

describe("platform write cap on real Redis", () => {
  it("allows 20 a minute per admin, and a refusal consumes nothing", async () => {
    const admin = uuidv7();
    for (let i = 0; i < 20; i++) expect(await take(admin)).toBe(0);
    const wait = await take(admin);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60_000);
    expect(await client.get("rl:platform-write:global")).toBe("20");
  });

  it("expires both counters within the window", async () => {
    const admin = uuidv7();
    expect(await take(admin)).toBe(0);
    for (const key of [`rl:platform-write:admin:${admin}`, "rl:platform-write:global"]) {
      const ttl = await client.pTTL(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60_000);
    }
  });

  it("allows 60 a minute in total", async () => {
    for (let a = 0; a < 3; a++) expect(await take(uuidv7(), 20)).toBe(0);
    const fourth = uuidv7();
    expect(await take(fourth)).toBeGreaterThan(0);
    expect(await client.get(`rl:platform-write:admin:${fourth}`)).toBeNull();
  });

  it("counts cost per row and takes all or nothing", async () => {
    const admin = uuidv7();
    expect(await take(admin, 15)).toBe(0);
    expect(await take(admin, 6)).toBeGreaterThan(0);
    expect(await take(admin, 5)).toBe(0);
    expect(await take(uuidv7(), 21)).toBeGreaterThan(0);
  });

  it("stays exact under concurrency", async () => {
    const admin = uuidv7();
    const results = await Promise.all(Array.from({ length: 50 }, () => take(admin)));
    expect(results.filter((r) => r === 0)).toHaveLength(20);
  });
});
