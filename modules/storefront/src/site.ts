import { randomBytes } from "node:crypto";

import { DomainError } from "@wise-biz/errors";
import { stale } from "@wise-biz/module-kit";

import { STOREFRONT_SITE_TOPIC, StorefrontSiteUpdatedV1 } from "./events.ts";

import type { PutSite, SiteDto } from "./schemas.ts";
import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";

/** TXT label a tenant publishes its verify token under, e.g. `_wisebiz.shop.example.com`. */
export const DNS_TXT_PREFIX = "_wisebiz";
export const verifyName = (domain: string): string => `${DNS_TXT_PREFIX}.${domain}`;

/** A site as stored, before the DNS instructions are added. */
export type SiteRecord = Omit<SiteDto, "dnsRecords" | "storeHost">;

export interface SiteRow {
  subdomain: string;
  custom_domain: string | null;
  domain_verified_at: Date | null;
  verify_token: string | null;
  enabled: boolean;
  version: number;
  updated_at: Date;
  pickup_branch_id: string | null;
  pickup_location_id: string | null;
}

export const COLUMNS =
  "subdomain, custom_domain, domain_verified_at, verify_token, enabled, version, updated_at, pickup_branch_id, pickup_location_id";

export const toDto = (r: SiteRow): SiteRecord => ({
  subdomain: r.subdomain,
  customDomain: r.custom_domain,
  domainVerified: r.domain_verified_at !== null,
  verifyToken: r.verify_token,
  enabled: r.enabled,
  version: r.version,
  updatedAt: r.updated_at.toISOString(),
  pickupBranchId: r.pickup_branch_id,
  pickupLocationId: r.pickup_location_id,
});

/** Adds the DNS records the tenant must publish. Empty without a custom domain; `baseDomain` is the platform suffix. */
export const withDnsRecords = (site: SiteRecord, baseDomain: string): SiteDto => ({
  ...site,
  storeHost: `${site.subdomain}.${baseDomain}`,
  dnsRecords:
    site.customDomain === null || site.verifyToken === null
      ? []
      : [
          { type: "CNAME", name: site.customDomain, value: `${site.subdomain}.${baseDomain}` },
          { type: "TXT", name: verifyName(site.customDomain), value: site.verifyToken },
        ],
});

/** The tenant's site, or undefined before the first PUT. RLS scopes the row. No DNS records (see withDnsRecords). */
export async function getSite(tx: TxHandle): Promise<SiteRecord | undefined> {
  const r = await tx.query<SiteRow>(`select ${COLUMNS} from storefront.sites`, []);
  const row = r.rows[0];
  return row === undefined ? undefined : toDto(row);
}

/** The outbox event for a site change: the purge consumer drops the tenant's edge cache. */
export function siteUpdatedOutbox(ctx: CommandContext, dto: SiteRecord): OutboxEvent {
  const tenantId = ctx.tenant.tenantId;
  const event = StorefrontSiteUpdatedV1.parse({
    id: ctx.ids.uuidv7(),
    type: StorefrontSiteUpdatedV1.type,
    version: StorefrontSiteUpdatedV1.version,
    source: "api/storefront",
    tenantId,
    subject: `site/${tenantId}`,
    time: ctx.now.toISOString(),
    correlationId: ctx.requestId,
    actor: { type: "user", id: ctx.userId },
    data: { subdomain: dto.subdomain, customDomain: dto.customDomain, enabled: dto.enabled },
  });
  return {
    id: event.id,
    topic: STOREFRONT_SITE_TOPIC,
    key: tenantId,
    type: event.type,
    version: event.version,
    payload: event,
  };
}

const CONFLICTS: Record<string, string> = {
  sites_subdomain_key: "That subdomain is taken.",
  sites_custom_domain_key: "That domain is already connected to another store.",
};

/**
 * Save the tenant's site if `ifMatch` is its current version (0 = no site yet; stale = 412). A new or changed custom
 * domain starts unverified with a fresh TXT token; clearing it drops the token. Taken subdomain/domain = 409.
 */
export async function putSiteCommand(
  tx: TxHandle,
  body: PutSite,
  ctx: CommandContext,
  baseDomain: string,
  ifMatch: number,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const token = body.customDomain === null ? null : randomBytes(16).toString("hex");
  // Omitted pickup keeps the stored pair (older clients send no pickup); null clears it.
  const setPickup = body.pickupBranchId !== undefined;
  const pickup = [body.pickupBranchId ?? null, body.pickupLocationId ?? null];
  let row: SiteRow | undefined;
  try {
    const r =
      ifMatch === 0
        ? await tx.query<SiteRow>(
            `insert into storefront.sites (tenant_id, subdomain, custom_domain, verify_token, enabled,
                                           pickup_branch_id, pickup_location_id)
             values ($1, $2, $3, $4, $5, $6, $7)
             on conflict (tenant_id) do nothing
             returning ${COLUMNS}`,
            [tenantId, body.subdomain, body.customDomain, token, body.enabled, ...pickup],
          )
        : await tx.query<SiteRow>(
            `update storefront.sites set
               subdomain = $2,
               enabled = $5,
               custom_domain = $3,
               domain_verified_at = case when custom_domain is not distinct from $3 then domain_verified_at end,
               verify_token = case when custom_domain is not distinct from $3 then verify_token else $4 end,
               pickup_branch_id = case when $7 then $8 else pickup_branch_id end,
               pickup_location_id = case when $7 then $9 else pickup_location_id end,
               version = version + 1,
               updated_at = $6
             where tenant_id = $1 and version = $10
             returning ${COLUMNS}`,
            [
              tenantId,
              body.subdomain,
              body.customDomain,
              token,
              body.enabled,
              ctx.now,
              setPickup,
              ...pickup,
              ifMatch,
            ],
          );
    row = r.rows[0];
  } catch (e) {
    const { code, constraint } = e as { code?: string; constraint?: string };
    const msg = constraint === undefined ? undefined : CONFLICTS[constraint];
    if (code === "23505" && msg !== undefined) throw new DomainError("CONFLICT", msg);
    throw e;
  }
  if (row === undefined) throw stale();
  const dto = toDto(row);
  return {
    status: 200,
    body: withDnsRecords(dto, baseDomain),
    audit: [
      {
        action: "storefront.site.updated",
        entity: "storefront.site",
        entityId: tenantId,
        after: {
          subdomain: dto.subdomain,
          customDomain: dto.customDomain,
          enabled: dto.enabled,
          pickupBranchId: dto.pickupBranchId,
          pickupLocationId: dto.pickupLocationId,
        },
      },
    ],
    events: [siteUpdatedOutbox(ctx, dto)],
  };
}
