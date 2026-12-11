import { defineEvent } from "@wise-biz/contracts";
import { z } from "zod";

/** One topic keyed by tenant (one site per tenant). */
export const STOREFRONT_SITE_TOPIC = "storefront.site";

/** A site's public settings changed: the purge consumer drops the tenant's edge cache. */
export const StorefrontSiteUpdatedV1 = defineEvent(
  "storefront.site.updated",
  1,
  z.object({
    subdomain: z.string(),
    customDomain: z.string().nullable(),
    enabled: z.boolean(),
  }),
);
