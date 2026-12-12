"use client";

import { useQuery } from "@tanstack/react-query";

import { ApiError, api, isNotFound } from "./api.ts";
import { delta } from "./reports.ts";

import type { QueryClient } from "@tanstack/react-query";

// ---- shapes (mirror modules/storefront/src/schemas.ts and analytics.ts) ----

export interface DnsRecord {
  readonly type: "CNAME" | "TXT";
  readonly name: string;
  readonly value: string;
}
export interface SiteDto {
  readonly subdomain: string;
  readonly customDomain: string | null;
  readonly domainVerified: boolean;
  readonly verifyToken: string | null;
  readonly enabled: boolean;
  readonly version: number;
  readonly updatedAt: string;
  readonly pickupBranchId: string | null;
  readonly pickupLocationId: string | null;
  readonly storeHost: string;
  readonly dnsRecords: readonly DnsRecord[];
}
export interface PutSite {
  readonly subdomain: string;
  readonly customDomain: string | null;
  readonly enabled: boolean;
  readonly pickupBranchId: string | null;
  readonly pickupLocationId: string | null;
}
export interface Ranked {
  readonly label: string;
  readonly value: number;
}
export interface SiteAnalytics {
  readonly days: readonly { day: string; views: number; visitors: number }[];
  readonly totals: {
    readonly views: number;
    readonly visitors: number;
    readonly previousViews: number;
    readonly previousVisitors: number;
  };
  readonly live: number;
  readonly pages: readonly Ranked[];
  readonly referrers: readonly Ranked[];
  readonly countries: readonly Ranked[];
  readonly devices: readonly Ranked[];
  readonly browsers: readonly Ranked[];
  readonly systems: readonly Ranked[];
}
export interface StorefrontAnalytics {
  readonly traffic: SiteAnalytics | null;
  readonly orders: readonly { day: string; orders: number }[];
  readonly totals: { readonly orders: number; readonly conversionRate: number | null };
}

/** What the settings form holds: pickup ids are "" until the person picks them. */
export interface StoreForm {
  readonly subdomain: string;
  readonly enabled: boolean;
  readonly customDomain: string;
  readonly branchId: string;
  readonly locationId: string;
}

export const RANGES = [7, 30, 90] as const;
export type Range = (typeof RANGES)[number];

// ---- fetchers and hooks ----

/** The shop's store, or null when it has none yet (the API answers 404 until the first save). */
export async function fetchSite(signal?: AbortSignal): Promise<SiteDto | null> {
  try {
    return await api<SiteDto>("GET", "/v1/storefront/site", { signal });
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

export const storefrontKeys = {
  site: (t: string) => [t, "storefront", "site"] as const,
  analytics: (t: string, range: Range) => [t, "storefront", "analytics", range] as const,
};

export const useSite = (t: string) =>
  useQuery({
    queryKey: storefrontKeys.site(t),
    queryFn: ({ signal }) => fetchSite(signal),
    staleTime: 0,
  });

export const useStorefrontAnalytics = (t: string, range: Range) =>
  useQuery({
    queryKey: storefrontKeys.analytics(t, range),
    queryFn: ({ signal }) =>
      api<StorefrontAnalytics>("GET", `/v1/storefront/analytics?range=${String(range)}`, {
        signal,
      }),
    staleTime: 30_000,
  });

/** Version is the one the form was loaded from (0 before the first save); a stale one answers 412. */
export const saveSite = (body: PutSite, version: number, idempotencyKey: string) =>
  api<SiteDto>("PUT", "/v1/storefront/site", { body, idempotencyKey, ifMatch: version });

/** Someone saved the store first (412): reload it and return the version now held, for the page's notice. */
export async function reloadSite(qc: QueryClient, t: string): Promise<number> {
  await qc.invalidateQueries({ queryKey: storefrontKeys.site(t) });
  return qc.getQueryData<SiteDto | null>(storefrontKeys.site(t))?.version ?? 0;
}

export const isStale = (err: unknown): boolean => err instanceof ApiError && err.status === 412;

export const verifyDomain = (idempotencyKey: string) =>
  api<SiteDto>("POST", "/v1/storefront/site/domain/verify", { body: {}, idempotencyKey });

// ---- pure helpers ----

export function formFromSite(site: SiteDto | null): StoreForm {
  return {
    subdomain: site?.subdomain ?? "",
    enabled: site?.enabled ?? false,
    customDomain: site?.customDomain ?? "",
    branchId: site?.pickupBranchId ?? "",
    locationId: site?.pickupLocationId ?? "",
  };
}

/** The request body from the form: lower-case names, null for every blank, pickup pair sent together. */
export function toPutSite(form: StoreForm): PutSite {
  const domain = form.customDomain.trim().toLowerCase();
  return {
    subdomain: form.subdomain.trim().toLowerCase(),
    enabled: form.enabled,
    customDomain: domain === "" ? null : domain,
    pickupBranchId: form.branchId === "" ? null : form.branchId,
    pickupLocationId: form.locationId === "" ? null : form.locationId,
  };
}

/** Conversion as a percentage with one decimal; a dash when there were no visitors to convert. */
export function formatConversion(rate: number | null): string {
  return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

/** Change against the previous period, in words. A rise from nothing is "New", not an infinite percentage. */
export function changeVsPrevious(current: number, previous: number): string {
  const d = delta(current, previous);
  if (d.direction === "new") return "New, nothing to compare with";
  if (d.direction === "flat" || d.pct === null) return "Same as previous period";
  return `${d.pct > 0 ? "+" : ""}${String(d.pct)}% vs previous period`;
}

/** The public address: the custom domain once verified, else the platform address. */
export function storeUrl(
  site: Pick<SiteDto, "storeHost" | "customDomain" | "domainVerified">,
): string {
  return `https://${site.domainVerified && site.customDomain !== null ? site.customDomain : site.storeHost}`;
}

export function storeStatus(site: Pick<SiteDto, "enabled"> | null): "Live" | "Off" {
  return site?.enabled === true ? "Live" : "Off";
}

/** Null when there is no custom domain to verify. */
export function domainStatus(
  site: Pick<SiteDto, "customDomain" | "domainVerified">,
): string | null {
  if (site.customDomain === null) return null;
  return site.domainVerified ? "Verified" : "Waiting for DNS";
}

/** The server's plain-words detail, else its title, else the fallback. */
export function problemDetail(err: unknown, fallback: string): string {
  if (!(err instanceof ApiError)) return fallback;
  return err.problem.detail ?? err.problem.title ?? fallback;
}

/** Field path to message, for inline errors beside the field. */
export function fieldErrors(err: unknown): ReadonlyMap<string, string> {
  if (!(err instanceof ApiError)) return new Map();
  return new Map((err.problem.errors ?? []).map((e) => [e.path, e.message]));
}

/** Verify answers 422 while the TXT record is not published yet: a status to show, not a failure. */
export function isDnsPending(err: unknown): boolean {
  return err instanceof ApiError && err.status === 422;
}
