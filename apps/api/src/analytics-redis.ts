import { createAnalyticsStore } from "@sahan-sac/analytics-kit";

import type { AnalyticsStore, AnalyticsStoreOptions } from "@sahan-sac/analytics-kit";

type Redis = Exclude<AnalyticsStoreOptions["redis"], null | (() => unknown)>;

/**
 * The node-redis v6 MULTI calls the adapter makes. Structural on purpose: createClient() generics differ per call
 * site, and the reply shapes are normalised here, so each method is typed as what the store needs.
 */
interface Multi {
  set(key: string, value: string, options: object): unknown;
  get(key: string): unknown;
  hIncrBy(key: string, field: string, by: number): unknown;
  hGetAll(key: string): unknown;
  hGet(key: string, field: string): unknown;
  pfAdd(key: string, element: string): unknown;
  pfCount(keys: string[]): unknown;
  zIncrBy(key: string, by: number, member: string): unknown;
  zAdd(key: string, member: { score: number; value: string }): unknown;
  zCount(key: string, min: number | string, max: number | string): unknown;
  zUnionStore(dest: string, keys: string[]): unknown;
  zRangeWithScores(key: string, start: number, stop: number, options: { REV: boolean }): unknown;
  zRemRangeByScore(key: string, min: number | string, max: number | string): unknown;
  zRemRangeByRank(key: string, start: number, stop: number): unknown;
  expire(key: string, seconds: number): unknown;
  del(keys: string[]): unknown;
  execAsPipeline(): Promise<unknown>;
}

/** Reshapes one command's reply into the form the store reads (node-redis and Upstash differ here). */
type Post = (reply: unknown) => unknown;

/** ZRANGE WITHSCORES: node-redis gives [{ value, score }], Upstash gives [member, score, ...]. */
const flatPairs: Post = (reply) =>
  (reply as { value: string; score: number }[]).flatMap((e) => [e.value, e.score]);

/**
 * One node-redis MULTI, queued like an Upstash pipeline. Every method queues a command and returns the pipeline, so
 * the store's conditional `pipe.zincrby(...)` chains work. exec() is one round trip (execAsPipeline, not MULTI/EXEC).
 */
function pipeline(multi: Multi) {
  const posts: (Post | undefined)[] = [];
  const queue = (post: Post | undefined, add: () => unknown) => {
    add();
    posts.push(post);
    return pipe;
  };
  const pipe = {
    set: (key: string, value: string, o: { nx?: boolean; ex?: number } = {}) =>
      queue(undefined, () =>
        multi.set(key, value, {
          ...(o.nx === true ? { condition: "NX" } : {}),
          ...(o.ex === undefined ? {} : { expiration: { type: "EX", value: o.ex } }),
        }),
      ),
    get: (key: string) => queue(undefined, () => multi.get(key)),
    hincrby: (key: string, field: string, by: number) =>
      queue(undefined, () => multi.hIncrBy(key, field, by)),
    hgetall: (key: string) => queue(undefined, () => multi.hGetAll(key)),
    hget: (key: string, field: string) => queue(undefined, () => multi.hGet(key, field)),
    pfadd: (key: string, element: string) => queue(undefined, () => multi.pfAdd(key, element)),
    pfcount: (...keys: string[]) => queue(undefined, () => multi.pfCount(keys)),
    zincrby: (key: string, by: number, member: string) =>
      queue(undefined, () => multi.zIncrBy(key, by, member)),
    zadd: (key: string, m: { score: number; member: string }) =>
      queue(undefined, () => multi.zAdd(key, { score: m.score, value: m.member })),
    zcount: (key: string, min: number | string, max: number | string) =>
      queue(undefined, () => multi.zCount(key, min, max)),
    zunionstore: (dest: string, _numKeys: number, keys: string[]) =>
      queue(undefined, () => multi.zUnionStore(dest, keys)),
    // The store only asks for the withScores form, reversed (top N by score).
    zrange: (key: string, start: number, stop: number) =>
      queue(flatPairs, () => multi.zRangeWithScores(key, start, stop, { REV: true })),
    zremrangebyscore: (key: string, min: number | string, max: number | string) =>
      queue(undefined, () => multi.zRemRangeByScore(key, min, max)),
    zremrangebyrank: (key: string, start: number, stop: number) =>
      queue(undefined, () => multi.zRemRangeByRank(key, start, stop)),
    expire: (key: string, seconds: number) => queue(undefined, () => multi.expire(key, seconds)),
    del: (...keys: string[]) => queue(undefined, () => multi.del(keys)),
    exec: async () => {
      const replies = (await multi.execAsPipeline()) as unknown[];
      return replies.map((reply, i) => {
        const post = posts[i];
        return post === undefined ? reply : post(reply);
      });
    },
  };
  return pipe;
}

/**
 * The Upstash-style client analytics-kit expects, backed by node-redis v6 (`client.multi()`). Only the subset the
 * store calls is implemented (see upstash-redis.d.ts).
 */
export function upstashPipelineAdapter(client: { multi(): unknown }): Redis {
  return { pipeline: () => pipeline(client.multi() as Multi) };
}

const MAX_TENANT_STORES = 1000;

/**
 * One analytics store per tenant, prefixed `sf:<tenantId>:` so keys never cross tenants. LRU by re-insert
 * (like storefront host.ts), capped so a flood of tenant ids cannot grow the map without bound.
 */
export function tenantAnalytics(
  redis: AnalyticsStoreOptions["redis"],
): (tenantId: string) => AnalyticsStore {
  const stores = new Map<string, AnalyticsStore>();
  return (tenantId) => {
    const hit = stores.get(tenantId);
    if (hit !== undefined) {
      stores.delete(tenantId);
      stores.set(tenantId, hit);
      return hit;
    }
    const store = createAnalyticsStore({ redis, prefix: `sf:${tenantId}:` });
    stores.set(tenantId, store);
    if (stores.size > MAX_TENANT_STORES) {
      const oldest = stores.keys().next();
      if (oldest.done !== true) stores.delete(oldest.value);
    }
    return store;
  };
}
