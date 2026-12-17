import { z } from "zod";

import { defineEvent } from "../events/index.ts";

export const BILLING_TOPIC = "billing";

/**
 * A tenant's plan, status or grants changed. Carries ids and a version only: consumers drop their cached entitlements
 * for `tenantId` and reload (docs/features/subscriptions.md). Subject: the tenant id.
 */
export const EntitlementsChangedV1 = defineEvent(
  "billing.entitlements.changed",
  1,
  z.strictObject({
    tenantId: z.string().min(1).max(64),
    version: z.number().int().min(1),
  }),
);

export const BILLING_EVENTS = [EntitlementsChangedV1] as const;

/** GET /v1/billing/subscription: what the owner console Billing page shows (read-only in the tracer). */
export const SubscriptionSummary = z.strictObject({
  plan: z.strictObject({ code: z.string(), name: z.string() }),
  status: z.enum(["trialing", "active", "past_due", "grace", "suspended", "canceled"]),
  trialEndsAt: z.iso.datetime({ offset: true }).nullable(),
  currentPeriodEnd: z.iso.datetime({ offset: true }).nullable(),
});
export type SubscriptionSummary = z.infer<typeof SubscriptionSummary>;

/** GET /v1/billing/usage: this period's counters against the plan's quotas (limit null = unlimited / pay-as-you-go). */
export const UsageSummary = z.strictObject({
  period: z.iso.date(),
  items: z.array(
    z.strictObject({
      key: z.enum(["sales", "terminal_days"]),
      used: z.number().int().min(0),
      limit: z.number().int().min(0).nullable(),
    }),
  ),
});
export type UsageSummary = z.infer<typeof UsageSummary>;
export * from "./platform.ts";
