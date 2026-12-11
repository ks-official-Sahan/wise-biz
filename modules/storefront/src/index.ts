import { resolveTxt as dnsResolveTxt } from "node:dns/promises";
import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { StorefrontSiteUpdatedV1 } from "./events.ts";
import { mountStorefrontRoutes } from "./http.ts";

import type { TenantAnalytics } from "./analytics.ts";
import type { ResolveTxt } from "./domain.ts";
import type { HostResolver } from "./host.ts";
import type { StorefrontPorts } from "./ports.ts";

export { STOREFRONT_SITE_TOPIC, StorefrontSiteUpdatedV1 } from "./events.ts";
export { cacheTag, HOST_HEADER, LOW_STOCK } from "./http.ts";
export type { Availability } from "./http.ts";
export { createHostResolver, parseHost } from "./host.ts";
export { DNS_TXT_PREFIX, verifyName } from "./site.ts";
export type { ResolveTxt } from "./domain.ts";
export type { TenantAnalytics } from "./analytics.ts";
export type { HostKey, HostResolver } from "./host.ts";
export type {
  CheckoutPorts,
  SfImage,
  SfOrder,
  SfProduct,
  SfVariant,
  ShopperCtx,
  StorefrontPorts,
} from "./ports.ts";
export { SHOPPER_TOKEN_HEADER } from "./checkout.ts";
export {
  cloudflarePurger,
  createStorefrontPurgeConsumer,
  noopPurger,
  PURGE_EVENTS,
  STOREFRONT_PURGE_CONSUMER,
} from "./purge.ts";
export type { CachePurger, StorefrontPurgeConsumer } from "./purge.ts";
export {
  PutSiteSchema,
  RESERVED_SUBDOMAINS,
  ShopperOrderSchema,
  SiteSchema,
  VerifyDomainSchema,
} from "./schemas.ts";
export type { PutSite, SiteDto } from "./schemas.ts";

export const STOREFRONT_PERMISSIONS = definePermissions("storefront", ["read", "write"]);

/**
 * Online store read side (P2-07a): site settings, tenant-by-host, public catalogue reads. Catalogue, prices and stock
 * come through `ports` (implemented in apps/api); the purge consumer is registered in apps/workers.
 */
export function createStorefrontModule(
  ports: StorefrontPorts,
  opts: {
    baseDomain: string;
    resolver?: HostResolver;
    shopperSecret: string;
    /** DNS TXT lookup for domain verification. Defaults to node:dns/promises. */
    resolveTxt?: ResolveTxt;
    /** Traffic analytics per tenant; absent means no traffic panel and a no-op beacon. */
    analytics?: TenantAnalytics | undefined;
  },
) {
  return defineModule({
    name: "storefront",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: STOREFRONT_PERMISSIONS,
    events: [StorefrontSiteUpdatedV1],
    routes: (app, deps) => {
      mountStorefrontRoutes(app, deps, ports, {
        ...opts,
        resolveTxt: opts.resolveTxt ?? dnsResolveTxt,
      });
    },
  });
}
