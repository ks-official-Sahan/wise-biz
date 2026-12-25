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
