"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";

import { api } from "./api.ts";
import { useCommand } from "./command.ts";
import { formatPrice, parsePrice, priceText } from "./pricing.ts";
import { STALE } from "./queries.ts";

import type { Built } from "./procurement.ts";

// ---- shapes (mirror the customers module campaign routes; the API still decides) ----

export type CampaignStatus = "draft" | "queued" | "sending" | "sent";

/** Who a campaign goes to, before the consent and email filters. Null means "no limit on this rule". */
export interface CampaignSegment {
  readonly recencyDays: number | null;
  readonly minFrequency: number | null;
  readonly minMonetaryMinor: number | null;
  readonly groupId: string | null;
}

export interface Campaign {
  readonly id: string;
  readonly name: string;
  readonly subject: string;
  readonly body: string;
  readonly segment: CampaignSegment;
  readonly status: CampaignStatus;
  readonly createdAt: string;
  readonly queuedAt: string | null;
  readonly sentAt: string | null;
  readonly sentCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
}

/** Body for POST and PATCH. Plain text only: the server stores it as typed. */
export interface CampaignInput {
  readonly name: string;
  readonly subject: string;
  readonly body: string;
  readonly segment: CampaignSegment;
}

/** Said beside every audience count and in the send dialog: the one rule people ask about. */
export const AUDIENCE_RULE =
  "Only customers who agreed to marketing and have an email address get it.";

export const STATUS_LABEL: Readonly<Record<CampaignStatus, string>> = {
  draft: "Draft",
  queued: "Queued to send",
  sending: "Sending",
  sent: "Sent",
};

// ---- keys and paths ----

export const campaignKeys = {
  all: (t: string) => [t, "customers", "campaigns"] as const,
  list: (t: string) => [t, "customers", "campaigns", "list"] as const,
  audience: (t: string, id: string) => [t, "customers", "campaigns", "audience", id] as const,
};

/** Collection path, or the path of one campaign when `id` is given. Ids are URL-encoded. */
export function campaignPath(id?: string): `/v1/${string}` {
  return id === undefined
    ? "/v1/customers/campaigns"
    : `/v1/customers/campaigns/${encodeURIComponent(id)}`;
}

export const audiencePath = (id: string): `/v1/${string}` => `${campaignPath(id)}/audience`;
export const sendPath = (id: string): `/v1/${string}` => `${campaignPath(id)}/send`;

// ---- fetch and mutate hooks ----

/** Newest first, capped at 200 by the API. */
export const useCampaigns = (t: string) =>
  useQuery({
    queryKey: campaignKeys.list(t),
    queryFn: ({ signal }) => api<{ items: Campaign[] }>("GET", campaignPath(), { signal }),
    staleTime: STALE.list,
    select: (d) => d.items,
  });

/** Eligible customers right now. Only runs when `enabled`, so the count is fetched on demand. */
export const useAudience = (t: string, id: string, enabled: boolean) =>
  useQuery({
    queryKey: campaignKeys.audience(t, id),
    queryFn: ({ signal }) => api<{ count: number }>("GET", audiencePath(id), { signal }),
    enabled,
    staleTime: STALE.live,
    select: (d) => d.count,
  });

/**
 * Create (id null) or update a draft. The arg carries the id, so a retry of the same save reuses its key and a save of
 * a different campaign never replays another campaign's key.
 */
export function useSaveCampaign(t: string, onSaved: (c: Campaign) => void, onDone?: () => void) {
  const qc = useQueryClient();
  return useCommand<{ readonly id: string | null; readonly body: CampaignInput }>(
    async ({ id, body }, key) => {
      const saved = await api<Campaign>(
        id === null ? "POST" : "PATCH",
        id === null ? campaignPath() : campaignPath(id),
        {
          body,
          idempotencyKey: key,
        },
      );
      await qc.invalidateQueries({ queryKey: campaignKeys.all(t) });
      onSaved(saved);
    },
    onDone,
    { keyed: true },
  );
}

/** Queues a draft. The dialog's ConfirmAction calls submit; a failure shows in the page, not the dialog. */
export function useSendCampaign(t: string, onDone?: () => void) {
  const qc = useQueryClient();
  return useCommand<{ readonly id: string }>(
    async ({ id }, key) => {
      await api<Campaign>("POST", sendPath(id), { idempotencyKey: key });
      await qc.invalidateQueries({ queryKey: campaignKeys.all(t) });
    },
    onDone,
    { keyed: true },
  );
}

// ---- form (pure: validation mirrors the API, which still decides) ----

/** Every field as typed. Spend is in major units ("12.50"); the body is built in minor units. */
export interface CampaignForm {
  readonly name: string;
  readonly subject: string;
  readonly body: string;
  readonly recencyDays: string;
  readonly minFrequency: string;
  readonly minSpend: string;
  readonly groupId: string;
}

export const CAMPAIGN_FORM_EMPTY: CampaignForm = {
  name: "",
  subject: "",
  body: "",
  recencyDays: "",
  minFrequency: "",
  minSpend: "",
  groupId: "",
};

/** The form a saved campaign loads into. Spend is shown in major units for the tenant currency. */
export function formFromCampaign(c: Campaign, currency: string): CampaignForm {
  const seg = c.segment;
  return {
    name: c.name,
    subject: c.subject,
    body: c.body,
    recencyDays: seg.recencyDays === null ? "" : String(seg.recencyDays),
    minFrequency: seg.minFrequency === null ? "" : String(seg.minFrequency),
    minSpend: seg.minMonetaryMinor === null ? "" : priceText(seg.minMonetaryMinor, currency),
    groupId: seg.groupId ?? "",
  };
}

const INT4_MAX = 2_147_483_647;

/** Whole number text within [min, max], or null. */
function whole(raw: string, min: number, max: number): number | null {
  const v = raw.trim();
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/** Blank becomes null (no limit on that rule); otherwise the value must be valid. Keyed by field name. */
export function buildCampaign(form: CampaignForm, currency: string): Built<CampaignInput> {
  const errors = new Map<string, string>();
  const name = form.name.trim();
  const subject = form.subject.trim();
  if (name === "" || name.length > 100) errors.set("name", "Name must be 1 to 100 characters.");
  if (subject === "" || subject.length > 150 || /[\r\n]/.test(form.subject))
    errors.set("subject", "Subject must be 1 to 150 characters on one line.");
  if (form.body.trim() === "" || form.body.length > 10_000)
    errors.set("body", "Message must be 1 to 10,000 characters.");

  let recencyDays: number | null = null;
  if (form.recencyDays.trim() !== "") {
    recencyDays = whole(form.recencyDays, 1, 3650);
    if (recencyDays === null) errors.set("recencyDays", "Enter whole days from 1 to 3650.");
  }

  let minFrequency: number | null = null;
  if (form.minFrequency.trim() !== "") {
    minFrequency = whole(form.minFrequency, 1, INT4_MAX);
    if (minFrequency === null) errors.set("minFrequency", "Enter a whole number, 1 or more.");
  }

  let minMonetaryMinor: number | null = null;
  if (form.minSpend.trim() !== "") {
    const parsed = parsePrice(form.minSpend, currency);
    if (typeof parsed === "string") errors.set("minSpend", parsed);
    else minMonetaryMinor = parsed;
  }

  if (errors.size > 0) return { ok: false, errors };
  return {
    ok: true,
    body: {
      name,
      subject,
      body: form.body,
      segment: {
        recencyDays,
        minFrequency,
        minMonetaryMinor,
        groupId: form.groupId === "" ? null : form.groupId,
      },
    },
  };
}

/** True when the form would save something different from the campaign as stored. */
export function isDirty(form: CampaignForm, saved: Campaign, currency: string): boolean {
  const built = buildCampaign(form, currency);
  const original = buildCampaign(formFromCampaign(saved, currency), currency);
  return !built.ok || !original.ok || JSON.stringify(built.body) !== JSON.stringify(original.body);
}

// ---- words (pure) ----

/** Plain words for a campaign's audience rules, e.g. "Bought in the last 30 days; at least 3 visits". */
export function segmentText(
  seg: CampaignSegment,
  groupName: string | undefined,
  currency: string,
): string {
  const parts: string[] = [];
  if (seg.recencyDays !== null)
    parts.push(
      `bought in the last ${String(seg.recencyDays)} ${seg.recencyDays === 1 ? "day" : "days"}`,
    );
  if (seg.minFrequency !== null)
    parts.push(
      `at least ${String(seg.minFrequency)} ${seg.minFrequency === 1 ? "visit" : "visits"}`,
    );
  if (seg.minMonetaryMinor !== null)
    parts.push(`spent at least ${formatPrice(seg.minMonetaryMinor, currency)}`);
  if (seg.groupId !== null) parts.push(`in group ${groupName ?? "(archived)"}`);
  if (parts.length === 0) return "All customers";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Counter line for a campaign row, in words so it never relies on colour. */
export function countersText(c: Campaign): string {
  return `Sent ${String(c.sentCount)}, skipped ${String(c.skippedCount)}, failed ${String(c.failedCount)}`;
}

/** The send dialog's line for an audience count. */
export function audienceText(count: number): string {
  if (count === 0) return "No customers match yet, so nothing would be sent.";
  return `${String(count)} ${count === 1 ? "customer" : "customers"} will get this.`;
}
