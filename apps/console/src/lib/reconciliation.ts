"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { ApiError, api } from "./api.ts";
import { formatPrice } from "./pricing.ts";
import { STALE } from "./queries.ts";

import type { InfiniteData } from "@tanstack/react-query";

// ---- shapes (mirror packages/contracts/generated/openapi.json: payments reconciliation) ----

export type ReconKind =
  | "missing_capture"
  | "missing_refund"
  | "unexpected_capture"
  | "unexpected_refund"
  | "amount_mismatch"
  | "refund_state_mismatch"
  | "unclaimed_capture"
  | "refund_stuck";
export type ReconStatus = "open" | "resolved";

export interface ReconCurrencyRow {
  readonly currency: string;
  readonly captured: { readonly count: number; readonly minor: number };
  readonly settled: { readonly count: number; readonly minor: number };
  readonly refundsSettledMinor: number;
  readonly issuesOpen: number;
}

export interface ReconDay {
  readonly day: string;
  readonly lastImportedAt: string | null;
  readonly currencies: readonly ReconCurrencyRow[];
}

export interface ReconIssue {
  readonly id: string;
  readonly kind: ReconKind;
  readonly subjectId: string;
  readonly intentId: string | null;
  readonly expectedMinor: number | null;
  readonly settledMinor: number | null;
  readonly currency: string | null;
  readonly status: ReconStatus;
  readonly note: string | null;
  readonly resolvedAt: string | null;
  readonly createdAt: string;
  readonly version: number;
}

export interface ReconIssuePage {
  readonly items: readonly ReconIssue[];
  readonly nextCursor: string | null;
}

export const RECON_KIND_LABEL: Readonly<Record<ReconKind, string>> = {
  missing_capture: "Capture not settled",
  missing_refund: "Refund not settled",
  unexpected_capture: "Settled without a capture",
  unexpected_refund: "Settled refund with no refund",
  amount_mismatch: "Settled amount differs",
  refund_state_mismatch: "Refund state differs",
  unclaimed_capture: "QR payment no sale claimed",
  refund_stuck: "Refund stuck at the gateway",
};

export const RECON_STATUS_LABEL: Readonly<Record<ReconStatus, string>> = {
  open: "Open",
  resolved: "Resolved",
};

export const RECON_NOTE_MAX = 500;

// ---- days (UTC) ----

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a calendar day written YYYY-MM-DD. */
export function isDay(value: string): boolean {
  if (!DAY_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

/** Yesterday in UTC, the default day: a settlement file for today is not complete yet. */
export function utcYesterday(now: Date): string {
  return dayShift(now.toISOString().slice(0, 10), -1);
}

/** Moves a YYYY-MM-DD day by whole days, in UTC. */
export function dayShift(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

// ---- money and words ----

/** Captured minus settled in minor units: positive means money captured but not settled. */
export function differenceMinor(row: ReconCurrencyRow): number {
  return row.captured.minor - row.settled.minor;
}

/** Difference in words, never colour alone. "Matches" when the day balances. */
export function differenceText(row: ReconCurrencyRow): string {
  const diff = differenceMinor(row);
  if (diff === 0) return "Matches";
  const amount = formatPrice(Math.abs(diff), row.currency);
  return diff > 0 ? `Settled short by ${amount}` : `Settled over by ${amount}`;
}

export function countText(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** Expected or settled amount of one issue. Null is "Not known", never zero. */
export function issueAmountText(minor: number | null, currency: string | null): string {
  if (minor === null || currency === null) return "Not known";
  return formatPrice(minor, currency);
}

export function whenText(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function lastImportedText(iso: string | null): string {
  return iso === null ? "Not imported yet" : `Last imported ${whenText(iso)}`;
}

// ---- keys and fetchers ----

export const reconKeys = {
  all: (t: string) => [t, "reconciliation"] as const,
  day: (t: string, day: string) => [t, "reconciliation", "day", day] as const,
  issues: (t: string, status: ReconStatus) => [t, "reconciliation", "issues", status] as const,
};

export const useReconDay = (t: string, day: string) =>
  useQuery({
    queryKey: reconKeys.day(t, day),
    queryFn: ({ signal }) =>
      api<ReconDay>("GET", `/v1/payments/reconciliation/days/${day}`, { signal }),
    enabled: isDay(day),
    staleTime: STALE.list,
  });

export const useReconIssues = (t: string, status: ReconStatus) =>
  useInfiniteQuery({
    queryKey: reconKeys.issues(t, status),
    queryFn: ({ signal, pageParam }) => {
      const q = new URLSearchParams({ status, limit: "50" });
      if (pageParam !== null) q.set("after", pageParam);
      return api<ReconIssuePage>("GET", `/v1/payments/reconciliation/issues?${q.toString()}`, {
        signal,
      });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: STALE.list,
  });

export interface ResolveArg {
  readonly id: string;
  readonly note: string;
  readonly version: number;
}

/** Resolve body; the note is trimmed and must be 1 to 500 characters (the API checks the same). */
export function buildResolveNote(
  note: string,
): { ok: true; note: string } | { ok: false; error: string } {
  const t = note.trim();
  if (t === "") return { ok: false, error: "Write a note saying how this was settled." };
  if (t.length > RECON_NOTE_MAX)
    return { ok: false, error: `Keep the note to ${String(RECON_NOTE_MAX)} characters.` };
  return { ok: true, note: t };
}

export function resolveIssue(arg: ResolveArg, idempotencyKey: string): Promise<ReconIssue> {
  return api<ReconIssue>(
    "POST",
    `/v1/payments/reconciliation/issues/${encodeURIComponent(arg.id)}/resolve`,
    {
      body: { note: arg.note, version: arg.version },
      idempotencyKey,
    },
  );
}

/** Optimistic removal from the Open list. Pure: returns new pages, the input is never mutated. */
export function withoutIssue(
  data: InfiniteData<ReconIssuePage> | undefined,
  id: string,
): InfiniteData<ReconIssuePage> | undefined {
  if (data === undefined) return undefined;
  return {
    pageParams: data.pageParams,
    pages: data.pages.map((pg) => ({ ...pg, items: pg.items.filter((i) => i.id !== id) })),
  };
}

/** True when the server says the issue was already resolved (409). */
export const isAlreadyResolved = (err: unknown): boolean =>
  err instanceof ApiError && err.status === 409;
