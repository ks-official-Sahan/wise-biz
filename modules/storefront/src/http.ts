import { createRoute, z } from "@hono/zod-openapi";
import { withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import {
  authorize,
  parseIfMatch,
  requireEntitlement,
  requireTenant,
  runCommand,
} from "@wise-biz/module-kit";

import { mountAnalyticsRoutes } from "./analytics.ts";
import { checkoutReady, mountCheckoutRoutes } from "./checkout.ts";
import { verifyDomainCommand } from "./domain.ts";
import { createHostResolver, parseHost } from "./host.ts";
import {
  PublicProductsQuery,
  PublicSearchQuery,
  PutSiteSchema,
  SiteSchema,
  VerifyDomainSchema,
} from "./schemas.ts";
import { getSite, putSiteCommand, withDnsRecords } from "./site.ts";

import type { TenantAnalytics } from "./analytics.ts";
import type { ResolveTxt } from "./domain.ts";
import type { HostResolver } from "./host.ts";
import type { SfProduct, StorefrontPorts } from "./ports.ts";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { TxHandle } from "@wise-biz/db";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { Context, MiddlewareHandler } from "hono";

/** The storefront app forwards the shopper's Host here; the API itself is never served on store hosts. */
export const HOST_HEADER = "x-storefront-host";

/** Units at or below this show as "low" (never the exact count: stock levels are business data). */
export const LOW_STOCK = 5;

export const cacheTag = (tenantId: string): string => `sf:${tenantId}`;

/**
 * Edge caches for 5 s and serves stale for 30 s while it refetches; publish purges the tag, so a price change shows
 * well inside the 10 s budget even if a purge is lost. Public catalogue data only: never personal data.
 */
const PUBLIC_CACHE = "public, max-age=0, s-maxage=5, stale-while-revalidate=30";

/** One body for every miss (unknown host, disabled store, unknown product), so responses are no oracle. */
const NOT_FOUND = { type: "about:blank", title: "Not found", status: 404, code: "NOT_FOUND" };

const needs =
  (permission: "storefront:read" | "storefront:write"): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    authorize(c, permission);
    await next();
  };

const getSiteRoute = createRoute({
  method: "get",
  path: "/v1/storefront/site",
  tags: ["storefront"],
  summary: "The tenant's storefront site settings",
  middleware: [needs("storefront:read")] as const,
  responses: {
    200: { description: "Site", content: { "application/json": { schema: SiteSchema } } },
  },
});

const putSiteRoute = createRoute({
  method: "put",
  path: "/v1/storefront/site",
  tags: ["storefront"],
  summary:
    "Create or update the storefront site (subdomain, custom domain, enabled). If-Match: current version (0 before the first save)",
  middleware: [needs("storefront:write")] as const,
  request: {
    body: { required: true, content: { "application/json": { schema: PutSiteSchema } } },
  },
  responses: {
    200: { description: "Saved", content: { "application/json": { schema: SiteSchema } } },
  },
});

const verifyDomainRoute = createRoute({
  method: "post",
  path: "/v1/storefront/site/domain/verify",
  tags: ["storefront"],
  summary: "Verify the custom domain against its TXT record (body: {})",
  middleware: [needs("storefront:write")] as const,
  responses: {
    200: {
      description: "Verified (or already verified)",
      content: { "application/json": { schema: SiteSchema } },
    },
  },
});

export type Availability = "in" | "low" | "out";

const availability = (units: number | undefined): Availability | null =>
  units === undefined ? null : units <= 0 ? "out" : units <= LOW_STOCK ? "low" : "in";

/** Adds prices and availability to a page of products: two batched queries, whatever the page size. */
async function enrich(
  ports: StorefrontPorts,
  tx: TxHandle,
  tenantId: string,
  products: readonly SfProduct[],
  at: Date,
) {
  const ids = products.flatMap((p) => p.variants.map((v) => v.id));
  const [prices, stock] =
    ids.length === 0
      ? [new Map<string, number>(), new Map<string, number>()]
      : await Promise.all([ports.prices(tx, tenantId, ids, at), ports.stock(tx, tenantId, ids)]);
  return products.map((p) => {
    const variants = p.variants.map((v) => ({
      ...v,
      priceMinor: prices.get(v.id) ?? null,
      availability: availability(stock.get(v.id)),
    }));
    const priced = variants.flatMap((v) => (v.priceMinor === null ? [] : [v.priceMinor]));
    return { ...p, variants, fromPriceMinor: priced.length === 0 ? null : Math.min(...priced) };
  });
}

const Uuid = z.uuid();

export function mountStorefrontRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  ports: StorefrontPorts,
  opts: {
    baseDomain: string;
    resolver?: HostResolver;
    shopperSecret: string;
    resolveTxt: ResolveTxt;
    analytics?: TenantAnalytics | undefined;
  },
): void {
  const resolver = opts.resolver ?? createHostResolver(deps.pool, deps.clock);

  // Plan gate (storefront): staff writes to the site need the feature. The /public/* shopper routes are not here.
  app.use("/v1/storefront/site", async (c, next) => {
    if (c.req.method !== "GET") await requireEntitlement(c as Context<AppEnv>, deps, "storefront");
    await next();
  });
  app.use("/v1/storefront/site/*", async (c, next) => {
    if (c.req.method !== "GET") await requireEntitlement(c as Context<AppEnv>, deps, "storefront");
    await next();
  });
  app.openapi(getSiteRoute, async (c) => {
    const tenant = requireTenant(c);
    const site = await withTenantTx(deps.pool, tenant, getSite);
    if (site === undefined) throw new DomainError("NOT_FOUND", "No storefront yet");
    return c.json(withDnsRecords(site, opts.baseDomain), 200);
  });

  app.openapi(putSiteRoute, async (c) => {
    const ifMatch = c.req.header("if-match");
    const res = await runCommand(c, deps, {
      permission: "storefront:write",
      entitlement: "storefront",
      input: PutSiteSchema,
      handler: (tx, body, ctx) =>
        putSiteCommand(tx, body, ctx, opts.baseDomain, parseIfMatch(ifMatch)),
    });
    return res as never;
  });

  app.openapi(verifyDomainRoute, async (c) => {
    // Already verified: a read, so no audit row and no event. Everything else goes through runCommand.
    const site = await withTenantTx(deps.pool, requireTenant(c), getSite);
    if (site?.domainVerified === true) return c.json(withDnsRecords(site, opts.baseDomain), 200);
    const res = await runCommand(c, deps, {
      permission: "storefront:write",
      entitlement: "storefront",
      input: VerifyDomainSchema,
      handler: verifyDomainCommand(opts.resolveTxt, opts.baseDomain),
    });
    return res as never;
  });

  /** Resolves the store from the forwarded host, runs `fn` in its tenant tx, and sets the edge cache headers. */
  const publicRead = async (
    c: Context<AppEnv>,
    fn: (tx: TxHandle, tenantId: string) => Promise<unknown>,
  ): Promise<Response> => {
    const key = parseHost(c.req.header(HOST_HEADER), opts.baseDomain);
    const tenantId = key === undefined ? undefined : await resolver.resolve(key);
    if (tenantId === undefined) return c.json(NOT_FOUND, 404);
    const body = await withTenantTx(deps.pool, { tenantId, requestId: c.get("requestId") }, (tx) =>
      fn(tx, tenantId),
    );
    // Misses are cached too (same tag), so a scan of unknown ids is absorbed at the edge; purge clears them with the rest.
    c.header("Cache-Control", PUBLIC_CACHE);
    c.header("Cache-Tag", cacheTag(tenantId));
    c.header("Vary", HOST_HEADER);
    return body === undefined ? c.json(NOT_FOUND, 404) : c.json(body, 200);
  };

  app.get("/v1/storefront/public/store", (c) =>
    publicRead(c, async (tx, tenantId) => {
      const store = await ports.store(tx, tenantId);
      if (store === undefined) return undefined;
      const site = await getSite(tx);
      return { ...store, subdomain: site?.subdomain ?? null, checkout: checkoutReady(site) };
    }),
  );

  app.get("/v1/storefront/public/categories", (c) =>
    publicRead(c, async (tx, tenantId) => ({ items: await ports.categories(tx, tenantId) })),
  );

  app.get("/v1/storefront/public/products", (c) => {
    const q = PublicProductsQuery.safeParse(c.req.query());
    if (!q.success) return c.json(NOT_FOUND, 404);
    return publicRead(c, async (tx, tenantId) => {
      const page = await ports.products(tx, tenantId, {
        limit: q.data.limit,
        ...(q.data.after === undefined ? {} : { after: q.data.after }),
        ...(q.data.category === undefined ? {} : { categoryId: q.data.category }),
      });
      const items = await enrich(ports, tx, tenantId, page.products, new Date(deps.clock.now()));
      return { items, next: page.next };
    });
  });

  app.get("/v1/storefront/public/search", (c) => {
    const q = PublicSearchQuery.safeParse(c.req.query());
    if (!q.success) return c.json(NOT_FOUND, 404);
    return publicRead(c, async (tx, tenantId) => {
      const products = await ports.search(tx, tenantId, q.data.q, q.data.limit);
      return { items: await enrich(ports, tx, tenantId, products, new Date(deps.clock.now())) };
    });
  });

  app.get("/v1/storefront/public/products/:id", (c) => {
    const id = Uuid.safeParse(c.req.param("id"));
    if (!id.success) return c.json(NOT_FOUND, 404);
    return publicRead(c, async (tx, tenantId) => {
      const p = await ports.product(tx, tenantId, id.data);
      if (p === undefined) return undefined;
      const [item] = await enrich(ports, tx, tenantId, [p], new Date(deps.clock.now()));
      return item;
    });
  });

  mountCheckoutRoutes(app, deps, ports, {
    baseDomain: opts.baseDomain,
    resolver,
    shopperSecret: opts.shopperSecret,
  });
  mountAnalyticsRoutes(app, deps, ports, {
    baseDomain: opts.baseDomain,
    resolver,
    analytics: opts.analytics,
  });
}
