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
  })
  .strict()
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
  })
  .openapi("StorefrontSite");
export type SiteDto = z.infer<typeof SiteSchema>;

export const PublicProductsQuery = z.object({
  category: z.uuid().optional(),
  after: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(60).default(24),
});

export const PublicSearchQuery = z.object({
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(48).default(24),
});
