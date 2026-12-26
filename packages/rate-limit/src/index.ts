export const RATE_LIMIT_TIMEOUT_MS = 200;

export interface HitStore {
  /** Fixed window: INCR + PEXPIRE NX + PTTL in one MULTI. */
  hit(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }>;
}

export interface Bucket {
  key: string;
  limit: number;
  windowMs: number;
}

/** Rejects after `ms`. The losing promise gets a no-op catch so a late rejection is never unhandled. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what} timed out after ${String(ms)} ms`));
    }, ms);
  });
  p.catch(() => undefined);
  return Promise.race([p, deadline]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Counts one hit in every bucket. Returns 0 when all are within limit, else the ms to wait. Throws when the store is
 * missing, slow or broken: every caller must treat that as a refusal (fail closed).
 */
export async function takeHits(
  store: HitStore | undefined,
  buckets: readonly Bucket[],
  timeoutMs: number = RATE_LIMIT_TIMEOUT_MS,
): Promise<number> {
  if (store === undefined) throw new Error("redis not configured");
  const results = await Promise.all(
    buckets.map((b) => withTimeout(store.hit(b.key, b.windowMs), timeoutMs, "rate limit")),
  );
  let retryAfterMs = 0;
  results.forEach((r, i) => {
    if (r.count > (buckets[i]?.limit ?? 0)) retryAfterMs = Math.max(retryAfterMs, r.ttlMs);
  });
  return retryAfterMs;
}

interface Multi {
  incr(key: string): Multi;
  pExpire(key: string, ms: number, mode: "NX"): Multi;
  pTTL(key: string): Multi;
  exec(): Promise<unknown[]>;
}

/** `HitStore.hit` over a node-redis client (structural, so this package has no dependency). */
export function nodeRedisHit(client: { multi(): Multi }): HitStore["hit"] {
  return async (key, windowMs) => {
    const reply = await client.multi().incr(key).pExpire(key, windowMs, "NX").pTTL(key).exec();
    const count = reply[0];
    const ttl = reply[2];
    if (typeof count !== "number" || typeof ttl !== "number") {
      throw new Error("unexpected MULTI reply");
    }
    return { count, ttlMs: ttl > 0 ? ttl : windowMs };
  };
}

/** 20 writes a minute per platform admin and 60 in total. */
export function platformWriteBuckets(adminId: string): readonly Bucket[] {
  return [
    { key: `rl:platform-write:admin:${adminId}`, limit: 20, windowMs: 60_000 },
    { key: "rl:platform-write:global", limit: 60, windowMs: 60_000 },
  ];
}

export interface CapStore {
  /** Adds `cost` to every bucket only if all stay within limit. Returns 0 when taken, else the ms to wait. */
  take(buckets: readonly Bucket[], cost: number): Promise<number>;
}

/** Like `takeHits`, but all buckets are checked and charged in one atomic step: a refusal consumes nothing. */
export async function takeCost(
  store: CapStore | undefined,
  buckets: readonly Bucket[],
  cost: number,
  timeoutMs: number = RATE_LIMIT_TIMEOUT_MS,
): Promise<number> {
  if (!Number.isInteger(cost) || cost < 1) throw new Error("cost must be a positive integer");
  if (store === undefined) throw new Error("redis not configured");
  return withTimeout(store.take(buckets, cost), timeoutMs, "rate limit");
}

// ARGV: cost, then (limit, windowMs) per key.
const TAKE = `
local wait = 0
for i, k in ipairs(KEYS) do
  if tonumber(redis.call('GET', k) or '0') + tonumber(ARGV[1]) > tonumber(ARGV[2 * i]) then
    local ttl = redis.call('PTTL', k)
    if ttl <= 0 then ttl = tonumber(ARGV[2 * i + 1]) end
    wait = math.max(wait, ttl)
  end
end
if wait > 0 then return wait end
for i, k in ipairs(KEYS) do
  redis.call('INCRBY', k, ARGV[1])
  redis.call('PEXPIRE', k, ARGV[2 * i + 1], 'NX')
end
return 0`;

interface Evaler {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

/** `CapStore` over a node-redis client (structural, so this package has no dependency). */
export function nodeRedisCap(client: Evaler): CapStore {
  return {
    async take(buckets, cost) {
      const reply = await client.eval(TAKE, {
        keys: buckets.map((b) => b.key),
        arguments: [String(cost), ...buckets.flatMap((b) => [String(b.limit), String(b.windowMs)])],
      });
      if (typeof reply !== "number") throw new Error("unexpected script reply");
      return reply;
    },
  };
}
