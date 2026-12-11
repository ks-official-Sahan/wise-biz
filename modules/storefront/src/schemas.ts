import { z } from "@hono/zod-openapi";

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Lowercase FQDN with at least one dot; each label 1..63 chars. */
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Names a platform host, so a tenant may not claim them. */
export const RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "app",
  "admin",
  "console",
  "platform",
  "mail",
  "static",
  "cdn",
  "status",
]);

export const PutSiteSchema = z
  .object({
    subdomain: z
      .string()
      .trim()
      .toLowerCase()
      .regex(SUBDOMAIN, "letters, digits and hyphens; 1-63 chars")
      .refine((s) => !RESERVED_SUBDOMAINS.has(s), "reserved name"),
    enabled: z.boolean(),
    customDomain: z.string().trim().toLowerCase().regex(DOMAIN, "a domain name").nullable(),
    /** Web orders are picked up here. Omit both to keep the stored pair; null both to turn checkout off. */
    pickupBranchId: z.uuid().nullable().optional(),
    pickupLocationId: z.uuid().nullable().optional(),
  })
  .strict()
  .refine(
    (b) =>
      (b.pickupBranchId === undefined) === (b.pickupLocationId === undefined) &&
      (b.pickupBranchId === null) === (b.pickupLocationId === null),
    { message: "set pickup branch and location together", path: ["pickupLocationId"] },
  )
  .openapi("PutStorefrontSite");
export type PutSite = z.infer<typeof PutSiteSchema>;

export const SiteSchema = z
  .object({
    subdomain: z.string(),
    customDomain: z.string().nullable(),
    domainVerified: z.boolean(),
    /** TXT record value the tenant publishes to prove the custom domain (checked in P2-07d). */
    verifyToken: z.string().nullable(),
    enabled: z.boolean(),
    version: z.number().int(),
    updatedAt: z.string(),
    pickupBranchId: z.string().nullable(),
    pickupLocationId: z.string().nullable(),
    /** The platform address the store is served at: `<subdomain>.<baseDomain>`. */
    storeHost: z.string(),
    /** What the tenant publishes at its DNS host: the CNAME for the custom domain and the TXT proof. Empty without one. */
    dnsRecords: z.array(
      z.object({ type: z.enum(["CNAME", "TXT"]), name: z.string(), value: z.string() }),
    ),
  })
  .openapi("StorefrontSite");
export type SiteDto = z.infer<typeof SiteSchema>;

/** Verify takes no fields; the body must still be a JSON object (`{}`), as runCommand reads it. */
export const VerifyDomainSchema = z.object({}).strict();

export const PublicProductsQuery = z.object({
  category: z.uuid().optional(),
  // The cursor is the last product id (keyset); anything else is a miss, not a DB error.
  after: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(60).default(24),
});

export const PublicSearchQuery = z.object({
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(48).default(24),
});

/** Normalised for lookup: trimmed, lowercased. 254 = the SMTP path limit. */
// Normalise before the format check, so " A@B.com " is accepted as "a@b.com".
const ShopperEmail = z.string().trim().toLowerCase().pipe(z.email().max(254));

export const OtpRequestSchema = z.object({ email: ShopperEmail }).strict();

export const OtpVerifySchema = z
  .object({ email: ShopperEmail, code: z.string().regex(/^\d{6}$/, "6 digits") })
  .strict();

export const ShopperOrderSchema = z
  .object({
    lines: z
      .array(z.object({ variantId: z.uuid(), qty: z.number().int().min(1).max(999) }).strict())
      .min(1)
      .max(100)
      .refine((ls) => new Set(ls.map((l) => l.variantId)).size === ls.length, "duplicate item"),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();
export type ShopperOrderBody = z.infer<typeof ShopperOrderSchema>;
