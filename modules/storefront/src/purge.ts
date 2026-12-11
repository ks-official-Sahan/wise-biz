import { cacheTag } from "./http.ts";

import type { PoolClient } from "pg";

export const STOREFRONT_PURGE_CONSUMER = "storefront.cache-purge";

/**
 * Events that change what a store page shows. Stock (inventory.movement.recorded) is left out on purpose: it fires on
 * every sale, and the 5 s edge TTL already keeps availability fresh enough.
 */
export const PURGE_EVENTS = [
  "catalog.product.upserted@v1",
  "catalog.variant.upserted@v1",
  "catalog.variant.archived@v1",
  "catalog.barcode.changed@v1",
  "pricing.price_list.upserted@v1",
  "pricing.price.changed@v1",
  "pricing.promotion.published@v1",
  "pricing.promotion.archived@v1",
  "storefront.site.updated@v1",
  "theming.theme.published@v1",
] as const;

export interface CachePurger {
  purge(tags: readonly string[]): Promise<void>;
}

export const noopPurger: CachePurger = { purge: () => Promise.resolve() };

/** Cloudflare accepts at most 30 tags per purge call. */
const TAGS_PER_CALL = 30;

/**
 * Purge by Cache-Tag through the Cloudflare API. Calls within `windowMs` are coalesced into one request (a bulk price
 * import emits one event per price); every caller awaits the shared flush, so a failure reaches each consumer and the
 * bus retries it. The token never leaves the Authorization header and is never logged.
 */
export function cloudflarePurger(opts: {
  zoneId: string;
  apiToken: string;
  windowMs?: number;
  fetch?: typeof fetch;
}): CachePurger {
  const doFetch = opts.fetch ?? fetch;
  const windowMs = opts.windowMs ?? 250;
  const url = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(opts.zoneId)}/purge_cache`;
  let pending: { tags: Set<string>; done: Promise<void> } | undefined;

  const send = async (tags: readonly string[]): Promise<void> => {
    for (let i = 0; i < tags.length; i += TAGS_PER_CALL) {
      const res = await doFetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ tags: tags.slice(i, i + TAGS_PER_CALL) }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`cloudflare purge failed: HTTP ${String(res.status)}`);
    }
  };

  return {
    purge(tags) {
      if (pending === undefined) {
        const batch = new Set<string>();
        const done = new Promise<void>((resolve, reject) => {
          setTimeout(() => {
            pending = undefined;
            send([...batch]).then(resolve, reject);
          }, windowMs);
        });
        pending = { tags: batch, done };
      }
      for (const t of tags) pending.tags.add(t);
      return pending.done;
    },
  };
}

export interface StorefrontPurgeConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: { readonly tenantId: string },
    ctx: { readonly client: PoolClient },
  ) => Promise<void>;
}

/** Structural twin of @wise-biz/events ConsumerDefinition: purges the event tenant's whole store tag. */
export function createStorefrontPurgeConsumer(purger: CachePurger): StorefrontPurgeConsumer {
  return {
    name: STOREFRONT_PURGE_CONSUMER,
    events: PURGE_EVENTS,
    maxAttempts: 5,
    handle: (event) => purger.purge([cacheTag(event.tenantId)]),
  };
}
