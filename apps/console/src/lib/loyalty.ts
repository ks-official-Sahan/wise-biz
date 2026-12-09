"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { isCurrency } from "@wise-biz/money";

import { ApiError, api } from "./api.ts";
import { formatPrice, parsePrice, priceText } from "./pricing.ts";
import { STALE } from "./queries.ts";

import type { Problem } from "./api.ts";
import type { Built } from "./procurement.ts";

// ---- shapes (mirror packages/contracts/src/loyalty/http.ts and modules/loyalty/src/schemas.ts) ----

/** GET /v1/loyalty/settings. Version 0 = never configured. */
export interface LoyaltySettingsView {
  readonly enabled: boolean;
  readonly currency: string;
  readonly earnMinorPerPoint: number;
  readonly pointValueMinor: number;
  readonly expiryMonths: number | null;
  readonly offlineCapBps: number;
  readonly offlineCapMaxMinor: number | null;
  readonly pendingTtlMinutes: number;
  readonly version: number;
}

export interface LoyaltyTier {
  readonly id: string;
  readonly name: string;
  readonly rank: number;
  readonly minLifetimePoints: number;
  readonly multiplierBps: number;
}

export interface LoyaltyReward {
  readonly id: string;
  readonly name: string;
  readonly costPoints: number;
  readonly valueMinor: number;
  readonly currency: string;
  readonly active: boolean;
  readonly version: number;
}

export interface LoyaltyRedemption {
  readonly id: string;
  readonly saleId: string;
  /** Null for a loyalty tender on a sale with no customer (flag `no_customer`). */
  readonly customerId: string | null;
  readonly points: number;
  readonly valueMinor: number;
  readonly mode: "online" | "settled_post_hoc";
  readonly flags: readonly string[];
  readonly resolvedAt: string | null;
}

export interface RedemptionPage {
  readonly items: readonly LoyaltyRedemption[];
  readonly nextCursor: string | null;
}

// ---- keys and fetchers ----

export const loyaltyKeys = {
  all: (t: string) => [t, "loyalty"] as const,
  settings: (t: string) => [t, "loyalty", "settings"] as const,
  tiers: (t: string) => [t, "loyalty", "tiers"] as const,
  rewards: (t: string) => [t, "loyalty", "rewards"] as const,
  flagged: (t: string) => [t, "loyalty", "flagged"] as const,
};

export const useLoyaltySettings = (t: string) =>
  useQuery({
    queryKey: loyaltyKeys.settings(t),
    queryFn: ({ signal }) => api<LoyaltySettingsView>("GET", "/v1/loyalty/settings", { signal }),
    staleTime: STALE.reference,
  });

export const useTiers = (t: string) =>
  useQuery({
    queryKey: loyaltyKeys.tiers(t),
    queryFn: ({ signal }) => api<{ items: LoyaltyTier[] }>("GET", "/v1/loyalty/tiers", { signal }),
    staleTime: STALE.reference,
    select: (d) => d.items,
  });

export const useRewards = (t: string) =>
  useQuery({
    queryKey: loyaltyKeys.rewards(t),
    queryFn: ({ signal }) =>
      api<{ items: LoyaltyReward[] }>("GET", "/v1/loyalty/rewards", { signal }),
    staleTime: STALE.reference,
    select: (d) => d.items,
  });

/** Flagged, unresolved redemptions, newest first. Keyset-paged. */
export const useFlagged = (t: string) =>
  useInfiniteQuery({
    queryKey: loyaltyKeys.flagged(t),
    queryFn: ({ signal, pageParam }) => {
      const q = new URLSearchParams({ flagged: "true", limit: "50" });
      if (pageParam !== null) q.set("after", pageParam);
      return api<RedemptionPage>("GET", `/v1/loyalty/redemptions?${q.toString()}`, { signal });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: STALE.live,
  });

/**
 * Mutations that need an If-Match header (settings, reward edits). lib/api.ts has no header option, so this is the one
 * place that sends one. Same error shape as api(): a non-2xx answer throws ApiError with the problem body.
 */
export async function mutateWithVersion<T>(
  method: "PUT" | "PATCH",
  path: `/v1/${string}`,
  version: number,
  body: unknown,
  idempotencyKey: string,
): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
      "if-match": `"${String(version)}"`,
    },
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
  const data: unknown = (res.headers.get("content-type") ?? "").includes("json")
    ? await res.json()
    : undefined;
  if (!res.ok) {
    const problem: Problem =
      typeof data === "object" && data !== null
        ? { status: res.status, ...data }
        : { status: res.status };
    throw new ApiError(problem);
  }
  return data as T;
}

// ---- words and numbers (pure) ----

const FLAG_LABEL: Readonly<Record<string, string>> = {
  over_cap: "Over the offline cap",
  insufficient_balance: "Balance too low",
  account_closed: "Account closed",
  tender_mismatch: "Tender mismatch",
  currency_mismatch: "Currency mismatch",
  no_customer: "No customer on the sale",
};

/** Plain words for a redemption flag; unknown flags show their name with underscores as spaces. */
export function flagText(flag: string): string {
  return FLAG_LABEL[flag] ?? flag.replace(/_/g, " ");
}

/**
 * When the redemption was made. The contract has no timestamp, but ids are UUIDv7: the first 48 bits are the Unix
 * milliseconds, so the id carries it.
 */
export function redemptionTime(id: string): Date {
  return new Date(parseInt(id.replace(/-/g, "").slice(0, 12), 16));
}

/** Money value of a number of points at the program's point value. */
export function pointsValueText(points: number, pointValueMinor: number, currency: string): string {
  return formatPrice(points * pointValueMinor, currency);
}

/** Basis points to a plain percentage string for an input: 5000 becomes "50", 1250 becomes "12.5". */
export function bpsToPercent(bps: number): string {
  return String(bps / 100);
}

/** Percentage text to basis points, or null when it is not a percentage from 0 to maxPercent with at most two decimals. */
export function percentToBps(input: string, maxPercent = 100): number | null {
  const raw = input.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return null;
  const bps = Math.round(Number(raw) * 100);
  return bps <= maxPercent * 100 ? bps : null;
}

/** Whole number text within [min, max], or null. */
function whole(raw: string, min: number, max: number): number | null {
  const v = raw.trim();
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

const INT4_MAX = 2_147_483_647;

// ---- forms (pure: validation mirrors the API, which still decides) ----

export interface SettingsForm {
  readonly enabled: boolean;
  readonly currency: string;
  readonly earnMinorPerPoint: string;
  readonly pointValueMinor: string;
  readonly expiryMonths: string;
  readonly offlineCapPercent: string;
  /** Money text in the currency ("1,500.00"); blank = no maximum. */
  readonly offlineCapMax: string;
  readonly pendingTtlMinutes: string;
}

export const SETTINGS_FORM_EMPTY: SettingsForm = {
  enabled: false,
  currency: "",
  earnMinorPerPoint: "100",
  pointValueMinor: "1",
  expiryMonths: "",
  offlineCapPercent: "50",
  offlineCapMax: "",
  pendingTtlMinutes: "1440",
};

/** Form values from a stored program. Money and percentages are shown as the user types them. */
export function settingsForm(v: LoyaltySettingsView): SettingsForm {
  return {
    enabled: v.enabled,
    currency: v.currency,
    earnMinorPerPoint: String(v.earnMinorPerPoint),
    pointValueMinor: String(v.pointValueMinor),
    expiryMonths: v.expiryMonths === null ? "" : String(v.expiryMonths),
    offlineCapPercent: bpsToPercent(v.offlineCapBps),
    offlineCapMax: v.offlineCapMaxMinor === null ? "" : priceText(v.offlineCapMaxMinor, v.currency),
    pendingTtlMinutes: String(v.pendingTtlMinutes),
  };
}

export interface SettingsBody {
  readonly enabled: boolean;
  readonly currency: string;
  readonly earnMinorPerPoint: number;
  readonly pointValueMinor: number;
  readonly expiryMonths: number | null;
  readonly offlineCapBps: number;
  readonly offlineCapMaxMinor: number | null;
  readonly pendingTtlMinutes: number;
}

/** PUT /v1/loyalty/settings body (no version: it travels in If-Match). Field keys match the API paths for 422 messages. */
export function buildSettings(f: SettingsForm): Built<SettingsBody> {
  const errors = new Map<string, string>();
  const currency = f.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency) || !isCurrency(currency))
    errors.set("currency", "Use a three-letter currency code, such as LKR.");
  const earn = whole(f.earnMinorPerPoint, 1, INT4_MAX);
  if (earn === null) errors.set("earnMinorPerPoint", "Enter the minor units per point, 1 or more.");
  const value = whole(f.pointValueMinor, 1, INT4_MAX);
  if (value === null)
    errors.set("pointValueMinor", "Enter the value of one point in minor units, 1 or more.");
  let expiry: number | null = null;
  if (f.expiryMonths.trim() !== "") {
    expiry = whole(f.expiryMonths, 1, 120);
    if (expiry === null)
      errors.set("expiryMonths", "Enter 1 to 120 months, or leave blank for no expiry.");
  }
  const bps = percentToBps(f.offlineCapPercent);
  if (bps === null) errors.set("offlineCapBps", "Enter a percentage from 0 to 100.");
  let cap: number | null = null;
  if (f.offlineCapMax.trim() !== "") {
    const parsed =
      currency === "" || !isCurrency(currency) ? "" : parsePrice(f.offlineCapMax, currency);
    if (typeof parsed === "number") cap = parsed;
    else errors.set("offlineCapMaxMinor", "Enter an amount, or leave blank for no maximum.");
  }
  const ttl = whole(f.pendingTtlMinutes, 1, 43_200);
  if (ttl === null) errors.set("pendingTtlMinutes", "Enter 1 to 43200 minutes.");
  if (errors.size > 0 || earn === null || value === null || bps === null || ttl === null)
    return { ok: false, errors };
  return {
    ok: true,
    body: {
      enabled: f.enabled,
      currency,
      earnMinorPerPoint: earn,
      pointValueMinor: value,
      expiryMonths: expiry,
      offlineCapBps: bps,
      offlineCapMaxMinor: cap,
      pendingTtlMinutes: ttl,
    },
  };
}

export interface TierForm {
  readonly name: string;
  readonly rank: string;
  readonly minLifetimePoints: string;
  /** Points multiplier as a percentage of standard: 100 is standard, 150 is one and a half times. */
  readonly multiplierPercent: string;
}

export const TIER_FORM_EMPTY: TierForm = {
  name: "",
  rank: "0",
  minLifetimePoints: "0",
  multiplierPercent: "100",
};

export function tierForm(t: LoyaltyTier): TierForm {
  return {
    name: t.name,
    rank: String(t.rank),
    minLifetimePoints: String(t.minLifetimePoints),
    multiplierPercent: bpsToPercent(t.multiplierBps),
  };
}

export function buildTier(f: TierForm): Built<Omit<LoyaltyTier, "id">> {
  const errors = new Map<string, string>();
  const name = f.name.trim();
  if (name === "") errors.set("name", "Enter a tier name.");
  else if (name.length > 100) errors.set("name", "Keep the name to 100 characters.");
  const rank = whole(f.rank, 0, INT4_MAX);
  if (rank === null)
    errors.set("rank", "Enter a whole number, 0 or more. Higher ranks are better tiers.");
  const min = whole(f.minLifetimePoints, 0, Number.MAX_SAFE_INTEGER);
  if (min === null) errors.set("minLifetimePoints", "Enter a whole number of points, 0 or more.");
  const bps = percentToBps(f.multiplierPercent, 1000);
  if (bps === null || bps < 1)
    errors.set("multiplierPercent", "Enter a multiplier from 0.01 to 1000 percent.");
  if (errors.size > 0 || rank === null || min === null || bps === null)
    return { ok: false, errors };
  return { ok: true, body: { name, rank, minLifetimePoints: min, multiplierBps: bps } };
}

export interface RewardForm {
  readonly name: string;
  readonly costPoints: string;
  /** Money text in the program currency. */
  readonly value: string;
  readonly active: boolean;
}

export const REWARD_FORM_EMPTY: RewardForm = { name: "", costPoints: "", value: "", active: true };

export function rewardForm(r: LoyaltyReward): RewardForm {
  return {
    name: r.name,
    costPoints: String(r.costPoints),
    value: priceText(r.valueMinor, r.currency),
    active: r.active,
  };
}

export function buildReward(
  f: RewardForm,
  currency: string,
): Built<{
  name: string;
  costPoints: number;
  valueMinor: number;
  currency: string;
  active: boolean;
}> {
  const errors = new Map<string, string>();
  const name = f.name.trim();
  if (name === "") errors.set("name", "Enter a reward name.");
  else if (name.length > 200) errors.set("name", "Keep the name to 200 characters.");
  const cost = whole(f.costPoints, 1, Number.MAX_SAFE_INTEGER);
  if (cost === null) errors.set("costPoints", "Enter the points needed, 1 or more.");
  const parsed = parsePrice(f.value, currency);
  if (typeof parsed !== "number" || parsed < 1)
    errors.set("value", "Enter the value of the reward, more than zero.");
  if (errors.size > 0 || cost === null || typeof parsed !== "number") return { ok: false, errors };
  return {
    ok: true,
    body: { name, costPoints: cost, valueMinor: parsed, currency, active: f.active },
  };
}
