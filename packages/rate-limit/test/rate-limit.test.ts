import { describe, expect, it, vi } from "vitest";

import {
  nodeRedisCap,
  nodeRedisHit,
  platformWriteBuckets,
  takeCost,
  takeHits,
  withTimeout,
} from "../src/index.ts";

const rule = (key: string, limit: number) => ({ key, limit, windowMs: 60_000 });
const store = (counts: Record<string, number>) => ({
  hit: (key: string) => Promise.resolve({ count: counts[key] ?? 1, ttlMs: 1500 }),
});

describe("takeHits", () => {
  it("allows up to the limit", async () => {
    await expect(takeHits(store({ a: 5 }), [rule("a", 5)])).resolves.toBe(0);
  });

  it("returns the longest wait of the buckets over limit", async () => {
    await expect(takeHits(store({ a: 6, b: 1 }), [rule("a", 5), rule("b", 5)])).resolves.toBe(1500);
  });

  it("rejects without a store, so callers fail closed", async () => {
    await expect(takeHits(undefined, [rule("a", 1)])).rejects.toThrow("redis not configured");
  });

  it("rejects when the store is slow", async () => {
    const slow = { hit: () => new Promise<never>(() => undefined) };
    await expect(takeHits(slow, [rule("a", 1)], 5)).rejects.toThrow("timed out after 5 ms");
  });
});

describe("withTimeout", () => {
  it("passes the value through", async () => {
    await expect(withTimeout(Promise.resolve(1), 100, "x")).resolves.toBe(1);
  });
});

describe("nodeRedisHit", () => {
  const client = (replies: unknown[]) => {
    const chain = {
      incr: vi.fn(() => chain),
      pExpire: vi.fn(() => chain),
      pTTL: vi.fn(() => chain),
      exec: vi.fn(() => Promise.resolve(replies)),
    };
    return { multi: () => chain };
  };

  it("reads count and ttl from one MULTI", async () => {
    await expect(nodeRedisHit(client([3, 1, 900]))("k", 1000)).resolves.toEqual({
      count: 3,
      ttlMs: 900,
    });
  });

  it("falls back to the window when the key has no ttl, and rejects odd replies", async () => {
    await expect(nodeRedisHit(client([1, 1, -1]))("k", 1000)).resolves.toEqual({
      count: 1,
      ttlMs: 1000,
    });
    await expect(nodeRedisHit(client(["x", 1, 1]))("k", 1000)).rejects.toThrow("MULTI");
  });
});

describe("takeCost", () => {
  const buckets = platformWriteBuckets("a");
  it("rejects without a store, on a slow store and on a failing one, so callers fail closed", async () => {
    await expect(takeCost(undefined, buckets, 1)).rejects.toThrow("redis not configured");
    const slow = { take: () => new Promise<never>(() => undefined) };
    await expect(takeCost(slow, buckets, 1, 5)).rejects.toThrow("timed out after 5 ms");
    const down = { take: () => Promise.reject(new Error("down")) };
    await expect(takeCost(down, buckets, 1)).rejects.toThrow("down");
  });

  it("refuses a cost that is not a positive integer", async () => {
    const ok = { take: () => Promise.resolve(0) };
    for (const cost of [0, -1, 1.5, Number.NaN])
      await expect(takeCost(ok, buckets, cost)).rejects.toThrow("cost");
  });

  it("rejects an unexpected script reply", async () => {
    const store = nodeRedisCap({ eval: () => Promise.resolve("OK") });
    await expect(takeCost(store, buckets, 1)).rejects.toThrow("unexpected");
  });
});
