import { timingSafeEqual } from "node:crypto";

import { DomainError } from "@wise-biz/errors";

import { COLUMNS, siteUpdatedOutbox, toDto, verifyName, withDnsRecords } from "./site.ts";

import type { SiteRow } from "./site.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";

/** Same contract as `dns/promises` resolveTxt: each record is its character-string chunks. */
export type ResolveTxt = (name: string) => Promise<string[][]>;

const DNS_TIMEOUT_MS = 5_000;
const MISSING = new Set(["ENOTFOUND", "ENODATA"]);
const NOT_YET = "TXT record not found yet. DNS changes can take up to an hour.";
const DNS_DOWN = "Could not reach DNS. Try again in a minute.";

/** TXT values for `name`; no record is an empty list. Timeouts and other DNS errors throw a retryable error. */
async function txtValues(resolveTxt: ResolveTxt, name: string): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("dns timeout"));
    }, DNS_TIMEOUT_MS);
  });
  try {
    const records = await Promise.race([resolveTxt(name), timeout]);
    return records.map((chunks) => chunks.join(""));
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && MISSING.has(code)) return [];
    throw new DomainError("VALIDATION_FAILED", DNS_DOWN);
  } finally {
    clearTimeout(timer);
  }
}

/** Constant time for equal lengths. A length mismatch returns early: the token length is public (fixed 32 hex). */
const sameSecret = (candidate: string, expected: string): boolean => {
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Proves control of the custom domain: the tenant publishes its verify token as a TXT record at `verifyName(domain)`.
 * Locks the site row, checks DNS, then stamps `domain_verified_at`. Callers must check "already verified" first (a
 * no-op answer has no audit row, which runCommand does not allow).
 */
export function verifyDomainCommand(resolveTxt: ResolveTxt, baseDomain: string) {
  return async (tx: TxHandle, _body: unknown, ctx: CommandContext): Promise<CommandResult> => {
    const locked = await tx.query<SiteRow>(
      `select ${COLUMNS} from storefront.sites where tenant_id = $1 for update`,
      [ctx.tenant.tenantId],
    );
    const row = locked.rows[0];
    if (row === undefined || row.custom_domain === null || row.verify_token === null) {
      throw new DomainError("NOT_FOUND", "No custom domain to verify");
    }
    if (row.domain_verified_at !== null) {
      // Lost a race with a concurrent verify; the first one already wrote the audit and event.
      throw new DomainError("CONFLICT", "Custom domain is already verified");
    }
    const token = row.verify_token;
    const values = await txtValues(resolveTxt, verifyName(row.custom_domain));
    if (!values.some((v) => sameSecret(v, token)))
      throw new DomainError("VALIDATION_FAILED", NOT_YET);

    const updated = await tx.query<SiteRow>(
      `update storefront.sites set domain_verified_at = $1, version = version + 1, updated_at = $1
       where tenant_id = $2 returning ${COLUMNS}`,
      [ctx.now, ctx.tenant.tenantId],
    );
    const row2 = updated.rows[0];
    if (row2 === undefined) throw new Error("storefront.sites verify update returned no row");
    const dto = toDto(row2);
    return {
      status: 200,
      body: withDnsRecords(dto, baseDomain),
      audit: [
        {
          action: "storefront.site.domain_verified",
          entity: "storefront.site",
          entityId: ctx.tenant.tenantId,
          after: { customDomain: dto.customDomain },
        },
      ],
      events: [siteUpdatedOutbox(ctx, dto)],
    };
  };
}
