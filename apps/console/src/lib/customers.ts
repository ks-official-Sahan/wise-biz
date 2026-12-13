"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { api, isNotFound } from "./api.ts";
import { STALE } from "./queries.ts";

import type { Built } from "./procurement.ts";

// ---- shapes (mirror modules/customers/src/application/*.ts and modules/loyalty contracts) ----

export type ConsentPurpose = "marketing_email" | "marketing_sms" | "loyalty";

export const CONSENT_PURPOSES: readonly ConsentPurpose[] = [
  "marketing_email",
  "marketing_sms",
  "loyalty",
];

export const CONSENT_LABEL: Readonly<Record<ConsentPurpose, string>> = {
  marketing_email: "Marketing email",
  marketing_sms: "Marketing text messages",
  loyalty: "Loyalty programme",
};

/** Console list row: presence flags only, never decrypted contact details. */
export interface CustomerSummary {
  readonly id: string;
  readonly displayName: string;
  readonly groupId: string | null;
  readonly hasPhone: boolean;
  readonly hasEmail: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly possibleDuplicateOf: string | null;
  readonly mergedInto: string | null;
}

export interface CustomerAddress {
  readonly id: string;
  readonly label: string;
  readonly line1: string;
  readonly line2?: string;
  readonly city: string;
  readonly region?: string;
  readonly postalCode?: string;
  readonly country: string;
  readonly isDefault: boolean;
}

export interface CustomerConsent {
  readonly id: string;
  readonly purpose: ConsentPurpose;
  readonly granted: boolean;
  readonly source: string;
  readonly recordedAt: string;
}

/** Decrypted profile (GET /v1/customers/{id}); also the export body. */
export interface CustomerProfile extends CustomerSummary {
  readonly phone: string | null;
  readonly email: string | null;
  readonly note: string | null;
  readonly addresses: readonly CustomerAddress[];
  readonly consents: readonly CustomerConsent[];
}

export interface CustomerPage {
  readonly items: readonly CustomerSummary[];
  readonly nextCursor: string | null;
}

export interface CustomerGroup {
  readonly id: string;
  readonly name: string;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LoyaltyAccount {
  readonly customerId: string;
  readonly status: "active" | "closed";
  readonly balance: number;
  readonly lifetimeEarned: number;
  readonly tierId: string | null;
  readonly version: number;
}

export interface LoyaltyLedgerEntry {
  readonly id: string;
  readonly entryKind: string;
  readonly points: number;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly occurredAt: string;
  readonly expiresAt: string | null;
}

export interface LoyaltyLedgerPage {
  readonly items: readonly LoyaltyLedgerEntry[];
  readonly nextCursor: string | null;
}

// ---- keys and fetchers ----

export interface CustomerFilters {
  readonly q: string;
  readonly groupId: string;
  readonly duplicates: boolean;
}

export const customerKeys = {
  all: (t: string) => [t, "customers"] as const,
  list: (t: string, f: CustomerFilters) => [t, "customers", "list", f] as const,
  groups: (t: string) => [t, "customers", "groups"] as const,
  detail: (t: string, id: string) => [t, "customers", "detail", id] as const,
  lookup: (t: string, kind: "phone" | "email", raw: string) =>
    [t, "customers", "lookup", kind, raw] as const,
  loyalty: (t: string) => [t, "loyalty"] as const,
  account: (t: string, id: string) => [t, "loyalty", "account", id] as const,
  ledger: (t: string, id: string) => [t, "loyalty", "ledger", id] as const,
};

/**
 * Query string for GET /v1/customers. Name search only: phone and email go through POST /lookup so they never reach a
 * URL.
 */
export function customerListQuery(f: CustomerFilters, after: string | null): string {
  const p = new URLSearchParams({ limit: "50" });
  const q = f.q.trim();
  if (q !== "") p.set("q", q);
  if (f.groupId !== "") p.set("groupId", f.groupId);
  if (f.duplicates) p.set("duplicates", "true");
  if (after !== null) p.set("after", after);
  return p.toString();
}

export const useCustomers = (t: string, f: CustomerFilters) =>
  useInfiniteQuery({
    queryKey: customerKeys.list(t, f),
    queryFn: ({ signal, pageParam }) =>
      api<CustomerPage>("GET", `/v1/customers?${customerListQuery(f, pageParam)}`, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: STALE.list,
  });

export const useGroups = (t: string) =>
  useQuery({
    queryKey: customerKeys.groups(t),
    queryFn: ({ signal }) =>
      api<{ items: CustomerGroup[] }>("GET", "/v1/customers/groups", { signal }),
    staleTime: STALE.reference,
    select: (d) => d.items,
  });

export const useCustomer = (t: string, id: string) =>
  useQuery({
    queryKey: customerKeys.detail(t, id),
    queryFn: ({ signal }) =>
      api<CustomerProfile>("GET", `/v1/customers/${encodeURIComponent(id)}`, { signal }),
    staleTime: STALE.live,
  });

/** Exact phone or email match. retry off: a miss is an answer, not a fault. */
export const useLookup = (t: string, kind: "phone" | "email", raw: string) =>
  useQuery({
    queryKey: customerKeys.lookup(t, kind, raw),
    queryFn: ({ signal }) =>
      api<CustomerSummary>("POST", "/v1/customers/lookup", {
        body: kind === "phone" ? { phone: raw } : { email: raw },
        signal,
      }),
    enabled: raw !== "",
    retry: false,
    staleTime: STALE.live,
  });

export const useLoyaltyAccount = (t: string, id: string) =>
  useQuery({
    queryKey: customerKeys.account(t, id),
    queryFn: ({ signal }) =>
      api<LoyaltyAccount>("GET", `/v1/loyalty/accounts/${encodeURIComponent(id)}`, { signal }),
    // A 404 is "not enrolled yet", an answer: no retry.
    retry: (count, err) => !isNotFound(err) && count < 2,
    staleTime: STALE.live,
  });

export const useLoyaltyLedger = (t: string, id: string) =>
  useInfiniteQuery({
    queryKey: customerKeys.ledger(t, id),
    queryFn: ({ signal, pageParam }) => {
      const q = new URLSearchParams({ limit: "50" });
      if (pageParam !== null) q.set("after", pageParam);
      return api<LoyaltyLedgerPage>(
        "GET",
        `/v1/loyalty/accounts/${encodeURIComponent(id)}/ledger?${q.toString()}`,
        { signal },
      );
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: STALE.live,
  });

// ---- words ----

/** Plain words for the contact details a customer has. */
/** One-line address for lists and pickers; blank parts are skipped. */
export function addressText(a: CustomerAddress): string {
  return [a.line1, a.line2, a.city, a.region, a.postalCode, a.country].filter(Boolean).join(", ");
}

export function contactText(c: Pick<CustomerSummary, "hasPhone" | "hasEmail">): string {
  if (c.hasPhone && c.hasEmail) return "Phone and email";
  if (c.hasPhone) return "Phone only";
  if (c.hasEmail) return "Email only";
  return "No contact details";
}

export function consentStateText(granted: boolean | undefined): string {
  if (granted === undefined) return "No decision yet";
  return granted ? "Granted" : "Not granted";
}

export function currentConsent(
  consents: readonly CustomerConsent[],
  purpose: ConsentPurpose,
): CustomerConsent | undefined {
  return consents.find((c) => c.purpose === purpose);
}

export function signedPoints(points: number): string {
  return points > 0 ? `+${String(points)}` : String(points);
}

const ENTRY_LABEL: Readonly<Record<string, string>> = {
  earn: "Earned",
  redeem: "Redeemed",
  reverse_earn: "Earn reversed",
  reverse_redeem: "Redemption reversed",
  expire: "Expired",
  adjust: "Adjusted",
  erase: "Erased",
  roundup: "Change to points",
  reverse_roundup: "Change to points voided",
};

export function entryKindText(kind: string): string {
  return ENTRY_LABEL[kind] ?? kind.replace(/_/g, " ");
}

// ---- forms (pure: validation mirrors the API, which still decides) ----

export type Errors = ReadonlyMap<string, string>;

const LIMIT_NAME = 200;
const LIMIT_PHONE = 40;
const LIMIT_EMAIL = 254;
const LIMIT_NOTE = 2000;

export interface ProfileForm {
  readonly displayName: string;
  readonly groupId: string;
  readonly phone: string;
  readonly email: string;
  readonly note: string;
}

export function profileForm(p: CustomerProfile): ProfileForm {
  return {
    displayName: p.displayName,
    groupId: p.groupId ?? "",
    phone: p.phone ?? "",
    email: p.email ?? "",
    note: p.note ?? "",
  };
}

/**
 * PATCH body with only the changed fields. An emptied contact field or note is sent as null (clears it). The server
 * stamps the change, so no version is sent: customers merge per field, last writer wins.
 */
export function buildProfilePatch(
  before: ProfileForm,
  next: ProfileForm,
): Built<Record<string, string | null>> {
  const errors = new Map<string, string>();
  const name = next.displayName.trim();
  if (name === "") errors.set("displayName", "Enter a name.");
  else if (name.length > LIMIT_NAME) errors.set("displayName", "Keep the name to 200 characters.");
  const phone = next.phone.trim();
  const email = next.email.trim();
  const note = next.note.trim();
  if (phone.length > LIMIT_PHONE) errors.set("phone", "Keep the phone to 40 characters.");
  if (email.length > LIMIT_EMAIL) errors.set("email", "Keep the email to 254 characters.");
  if (note.length > LIMIT_NOTE) errors.set("note", "Keep the note to 2000 characters.");
  if (errors.size > 0) return { ok: false, errors };

  const body: Record<string, string | null> = {};
  if (name !== before.displayName.trim()) body.displayName = name;
  if (next.groupId !== before.groupId) body.groupId = next.groupId === "" ? null : next.groupId;
  if (phone !== before.phone.trim()) body.phone = phone === "" ? null : phone;
  if (email !== before.email.trim()) body.email = email === "" ? null : email;
  if (note !== before.note.trim()) body.note = note === "" ? null : note;
  return { ok: true, body };
}

export function lookupBody(
  kind: "phone" | "email",
  raw: string,
): Built<{ phone: string } | { email: string }> {
  const v = raw.trim();
  if (v === "")
    return {
      ok: false,
      errors: new Map([[kind, kind === "phone" ? "Enter a phone number." : "Enter an email."]]),
    };
  return { ok: true, body: kind === "phone" ? { phone: v } : { email: v } };
}

export interface AddressForm {
  readonly label: string;
  readonly line1: string;
  readonly line2: string;
  readonly city: string;
  readonly region: string;
  readonly postalCode: string;
  readonly country: string;
}

export function buildAddress(f: AddressForm): Built<Record<string, string>> {
  const errors = new Map<string, string>();
  const line1 = f.line1.trim();
  const city = f.city.trim();
  const country = f.country.trim().toUpperCase();
  if (line1 === "") errors.set("line1", "Enter the first line of the address.");
  if (city === "") errors.set("city", "Enter the city.");
  if (!/^[A-Z]{2}$/.test(country))
    errors.set("country", "Use a two-letter country code, such as LK.");
  if (errors.size > 0) return { ok: false, errors };
  const body: Record<string, string> = { line1, city, country };
  const opt: [keyof AddressForm, string][] = [
    ["label", f.label.trim()],
    ["line2", f.line2.trim()],
    ["region", f.region.trim()],
    ["postalCode", f.postalCode.trim()],
  ];
  for (const [k, v] of opt) if (v !== "") body[k] = v;
  return { ok: true, body };
}

export function buildGroupName(name: string): Built<{ name: string }> {
  const v = name.trim();
  if (v === "") return { ok: false, errors: new Map([["name", "Enter a group name."]]) };
  if (v.length > 100)
    return { ok: false, errors: new Map([["name", "Keep the name to 100 characters."]]) };
  return { ok: true, body: { name: v } };
}

export interface AdjustForm {
  readonly points: string;
  readonly reason: string;
}

/** `id` is the request's own UUIDv7: the server uses it as the adjustment identity, so a retry replays. */
export function buildAdjust(
  customerId: string,
  id: string,
  f: AdjustForm,
): Built<{ id: string; customerId: string; points: number; reason: string }> {
  const errors = new Map<string, string>();
  const raw = f.points.trim();
  const points = /^[+-]?\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(points) || points === 0)
    errors.set("points", "Enter a whole number of points, such as 25 or -10. Zero is not allowed.");
  const reason = f.reason.trim();
  if (reason === "") errors.set("reason", "Say why the points change.");
  else if (reason.length > 500) errors.set("reason", "Keep the reason to 500 characters.");
  if (errors.size > 0) return { ok: false, errors };
  return { ok: true, body: { id, customerId, points, reason } };
}

/** Merge request for POST /{sourceId}/merge: "this" keeps the open customer, "other" keeps the duplicate. */
export function mergeRequest(
  thisId: string,
  otherId: string,
  keep: "this" | "other",
): { sourceId: string; intoId: string } {
  return keep === "this"
    ? { sourceId: otherId, intoId: thisId }
    : { sourceId: thisId, intoId: otherId };
}

/** Erase needs the word typed. Case and surrounding spaces do not matter. */
export function eraseConfirmed(typed: string): boolean {
  return typed.trim().toUpperCase() === "ERASE";
}
