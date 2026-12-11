import type pg from "pg";

/** Which lookup a request host maps to. */
export type HostKey = { subdomain: string; domain?: never } | { domain: string; subdomain?: never };

const HOST = /^[a-z0-9.-]{1,253}$/;

/**
 * Parses the storefront host: lowercase, port and trailing dot dropped. `<label>.<baseDomain>` is a subdomain lookup;
 * the bare base domain and nested labels are not stores; anything else is a custom domain. Returns undefined for junk.
 */
export function parseHost(raw: string | undefined, baseDomain: string): HostKey | undefined {
  if (raw === undefined) return undefined;
  const host = raw.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!HOST.test(host) || !host.includes(".")) return undefined;
  const base = baseDomain.toLowerCase();
  if (host === base) return undefined;
  const suffix = `.${base}`;
  if (host.endsWith(suffix)) {
    const label = host.slice(0, -suffix.length);
    return label.includes(".") ? undefined : { subdomain: label };
  }
  return { domain: host };
}

interface Entry {
  tenantId: string | null;
  expires: number;
}

export interface HostResolver {
  resolve(key: HostKey): Promise<string | undefined>;
}

/**
 * Host -> tenant id via storefront.tenant_by_host, behind an in-process LRU with TTL (hits 60 s, misses 10 s), so a hot
 * store costs no query and an unknown-host flood costs at most one query per host per 10 s.
 * shortcut: per-process cache, a disabled site keeps serving <=60 s here (+ edge TTL); move to Redis pub/sub if that matters.
 */
export function createHostResolver(
  pool: pg.Pool,
  clock: { now(): number },
  opts: { max?: number; hitTtlMs?: number; missTtlMs?: number } = {},
): HostResolver {
  const max = opts.max ?? 10_000;
  const hitTtl = opts.hitTtlMs ?? 60_000;
  const missTtl = opts.missTtlMs ?? 10_000;
  const cache = new Map<string, Entry>();
  return {
    async resolve(key) {
      const k = key.subdomain === undefined ? `d:${key.domain}` : `s:${key.subdomain}`;
      const now = clock.now();
      const hit = cache.get(k);
      if (hit !== undefined && hit.expires > now) {
        cache.delete(k);
        cache.set(k, hit); // Map keeps insertion order: re-insert = most recently used.
        return hit.tenantId ?? undefined;
      }
      const r = await pool.query<{ t: string | null }>(
        "select storefront.tenant_by_host($1, $2) as t",
        [key.subdomain ?? null, key.domain ?? null],
      );
      const tenantId = r.rows[0]?.t ?? null;
      cache.delete(k);
      cache.set(k, { tenantId, expires: now + (tenantId === null ? missTtl : hitTtl) });
      if (cache.size > max) {
        const oldest = cache.keys().next();
        if (oldest.done !== true) cache.delete(oldest.value);
      }
      return tenantId ?? undefined;
    },
  };
}
