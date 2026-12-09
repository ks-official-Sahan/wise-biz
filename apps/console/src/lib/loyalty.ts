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
  readonly operatorPointsEnabled: boolean;
  readonly operatorMinorPerPoint: number;
  readonly upsellLineThreshold: number;
  readonly upsellBonusPoints: number;
  readonly lowVoidBonusPoints: number;
  /** Void rate cap in basis points of sales (200 is 2%). */
  readonly lowVoidMaxBps: number;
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
  earnRules: (t: string) => [t, "loyalty", "earn-rules"] as const,
  leaderboard: (t: string, branchId: string, month: string) =>
    [t, "loyalty", "leaderboard", branchId, month] as const,
};

export interface OperatorRank {
  readonly operatorId: string;
  readonly points: number;
  /** Ties share a rank. */
  readonly rank: number;
}

/** Path for GET /v1/loyalty/operators/leaderboard. Pure, so the query text is testable. */
export function leaderboardPath(branchId: string, month: string): `/v1/${string}` {
  return `/v1/loyalty/operators/leaderboard?${new URLSearchParams({ branchId, month }).toString()}`;
}

/** Operator points for one branch and one UTC month, ranked. Disabled until a branch is known. */
export const useOperatorLeaderboard = (t: string, branchId: string, month: string) =>
  useQuery({
    queryKey: loyaltyKeys.leaderboard(t, branchId, month),
    queryFn: ({ signal }) =>
      api<{ items: OperatorRank[] }>("GET", leaderboardPath(branchId, month), { signal }),
    enabled: branchId !== "",
    staleTime: STALE.list,
    select: (d) => d.items,
  });

export interface MonthOption {
  /** "YYYY-MM", UTC, as the API takes it. */
  readonly value: string;
  readonly label: string;
}

/** The month of `now` and the months before it, newest first. Months are UTC, like the API. */
export function recentMonths(now: Date, count: number): MonthOption[] {
  const out: MonthOption[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push({
      value: `${String(d.getUTCFullYear())}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
      label: d.toLocaleString(undefined, { month: "long", year: "numeric", timeZone: "UTC" }),
    });
  }
  return out;
}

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
  readonly operatorPointsEnabled: boolean;
  readonly operatorMinorPerPoint: string;
  readonly upsellLineThreshold: string;
  readonly upsellBonusPoints: string;
  readonly lowVoidBonusPoints: string;
  /** Void rate cap as a percentage of sales ("2" is 2%). */
  readonly lowVoidMaxPercent: string;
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
  operatorPointsEnabled: false,
  operatorMinorPerPoint: "100",
  upsellLineThreshold: "5",
  upsellBonusPoints: "0",
  lowVoidBonusPoints: "0",
  lowVoidMaxPercent: "2",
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
    operatorPointsEnabled: v.operatorPointsEnabled,
    operatorMinorPerPoint: String(v.operatorMinorPerPoint),
    upsellLineThreshold: String(v.upsellLineThreshold),
    upsellBonusPoints: String(v.upsellBonusPoints),
    lowVoidBonusPoints: String(v.lowVoidBonusPoints),
    lowVoidMaxPercent: bpsToPercent(v.lowVoidMaxBps),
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
  readonly operatorPointsEnabled: boolean;
  readonly operatorMinorPerPoint: number;
  readonly upsellLineThreshold: number;
  readonly upsellBonusPoints: number;
  readonly lowVoidBonusPoints: number;
  readonly lowVoidMaxBps: number;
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
  const opMinor = whole(f.operatorMinorPerPoint, 1, INT4_MAX);
  if (opMinor === null)
    errors.set("operatorMinorPerPoint", "Enter the spend per operator point, 1 or more.");
  const upsellLines = whole(f.upsellLineThreshold, 1, INT4_MAX);
  if (upsellLines === null) errors.set("upsellLineThreshold", "Enter a line count, 1 or more.");
  const upsellBonus = whole(f.upsellBonusPoints, 0, INT4_MAX);
  if (upsellBonus === null) errors.set("upsellBonusPoints", "Enter bonus points, 0 or more.");
  const lowVoidBonus = whole(f.lowVoidBonusPoints, 0, INT4_MAX);
  if (lowVoidBonus === null) errors.set("lowVoidBonusPoints", "Enter bonus points, 0 or more.");
  const lowVoidBps = percentToBps(f.lowVoidMaxPercent);
  if (lowVoidBps === null) errors.set("lowVoidMaxBps", "Enter a void rate from 0 to 100 percent.");
  if (
    errors.size > 0 ||
    earn === null ||
    value === null ||
    bps === null ||
    ttl === null ||
    opMinor === null ||
    upsellLines === null ||
    upsellBonus === null ||
    lowVoidBonus === null ||
    lowVoidBps === null
  )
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
      operatorPointsEnabled: f.operatorPointsEnabled,
      operatorMinorPerPoint: opMinor,
      upsellLineThreshold: upsellLines,
      upsellBonusPoints: upsellBonus,
      lowVoidBonusPoints: lowVoidBonus,
      lowVoidMaxBps: lowVoidBps,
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

// ---- earn rules (category and promotion multipliers; API: /v1/loyalty/earn-rules) ----

export interface EarnRule {
  readonly id: string;
  readonly kind: "category" | "promotion";
  readonly targetId: string;
  /** 10000 is 1×, 15000 is 1.5×. The API accepts 1× to 10×. */
  readonly multiplierBps: number;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly active: boolean;
  readonly version: number;
}

export const useEarnRules = (t: string) =>
  useQuery({
    queryKey: loyaltyKeys.earnRules(t),
    queryFn: ({ signal }) =>
      api<{ items: EarnRule[] }>("GET", "/v1/loyalty/earn-rules", { signal }),
    staleTime: STALE.list,
    select: (d) => d.items,
  });

/** Basis points to the plain multiplier text: 10000 is "1", 12550 is "1.255". */
export function bpsToMultiplier(bps: number): string {
  return String(Number((bps / 10_000).toFixed(4)));
}

/** Basis points to the label people read: 20000 is "2×". */
export function multiplierText(bps: number): string {
  return `${bpsToMultiplier(bps)}×`;
}

/** Multiplier text ("2", "1.5") to basis points: 1× to 10×, at most four decimals; null otherwise. */
export function multiplierToBps(input: string): number | null {
  const raw = input.trim();
  if (!/^\d+(\.\d{1,4})?$/.test(raw)) return null;
  const bps = Math.round(Number(raw) * 10_000);
  return bps >= 10_000 && bps <= 100_000 ? bps : null;
}

/** Local date-time input text ("2026-12-09T10:30") to an ISO instant, or null when blank or not a date. */
export function localToIso(text: string): string | null {
  if (text.trim() === "") return null;
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** An ISO instant to local date-time input text, for editing. Blank for null. */
export function isoToLocal(iso: string | null): string {
  if (iso === null) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Plain-words window: "Always" or "From … to …" in the viewer's locale. */
export function windowText(r: Pick<EarnRule, "startsAt" | "endsAt">): string {
  if (r.startsAt === null && r.endsAt === null) return "Always";
  const at = (iso: string | null) =>
    iso === null
      ? "…"
      : new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return `${at(r.startsAt)} to ${at(r.endsAt)}`;
}

/** Name of the category or promotion a rule points at. Falls back to a short id when the name is not loaded. */
export function earnTargetName(
  r: Pick<EarnRule, "targetId">,
  names: ReadonlyMap<string, string>,
): string {
  return names.get(r.targetId) ?? `Unknown target (${r.targetId.slice(0, 8)})`;
}

export interface EarnRuleForm {
  readonly kind: "category" | "promotion";
  readonly targetId: string;
  readonly multiplier: string;
  /** Local date-time text; blank = no start. */
  readonly startsAt: string;
  /** Local date-time text; blank = no end. */
  readonly endsAt: string;
  readonly active: boolean;
}

export const EARN_RULE_FORM_EMPTY: EarnRuleForm = {
  kind: "category",
  targetId: "",
  multiplier: "2",
  startsAt: "",
  endsAt: "",
  active: true,
};

export function earnRuleForm(r: EarnRule): EarnRuleForm {
  return {
    kind: r.kind,
    targetId: r.targetId,
    multiplier: bpsToMultiplier(r.multiplierBps),
    startsAt: isoToLocal(r.startsAt),
    endsAt: isoToLocal(r.endsAt),
    active: r.active,
  };
}

export interface EarnRuleBody {
  readonly kind: "category" | "promotion";
  readonly targetId: string;
  readonly multiplierBps: number;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly active: boolean;
}

/** One window end. Unchanged text keeps the stored instant, so an edit never moves a window by a rounding minute. */
function windowPart(
  text: string,
  was: string | null,
  key: string,
  errors: Map<string, string>,
): string | null {
  if (text.trim() === "") return null;
  if (text === isoToLocal(was)) return was;
  const iso = localToIso(text);
  if (iso === null) errors.set(key, "Enter a date and time, or leave it blank.");
  return iso;
}

/**
 * Create or edit body. `original` is the stored rule when editing: its window is kept unless the text changed. The API
 * still decides (409 for a second active rule, 422 for a window that ends before it starts).
 */
export function buildEarnRule(
  f: EarnRuleForm,
  original: EarnRule | null = null,
): Built<EarnRuleBody> {
  const errors = new Map<string, string>();
  const bps = multiplierToBps(f.multiplier);
  if (bps === null)
    errors.set(
      "multiplierBps",
      "Enter a multiplier from 1 to 10, with up to four decimals, such as 1.5.",
    );
  if (f.targetId.trim() === "") errors.set("targetId", "Choose a category or promotion.");
  const startsAt = windowPart(f.startsAt, original?.startsAt ?? null, "startsAt", errors);
  const endsAt = windowPart(f.endsAt, original?.endsAt ?? null, "endsAt", errors);
  if (startsAt !== null && endsAt !== null && Date.parse(endsAt) <= Date.parse(startsAt))
    errors.set("endsAt", "The end must be after the start.");
  if (errors.size > 0 || bps === null) return { ok: false, errors };
  return {
    ok: true,
    body: {
      kind: f.kind,
      targetId: f.targetId,
      multiplierBps: bps,
      startsAt,
      endsAt,
      active: f.active,
    },
  };
}
