import { z } from "zod";

import { defineEvent } from "../events/index.ts";

import { InvoiceIssuedV1, InvoicePaidV1 } from "./invoices.ts";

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

/**
 * A scheduled downgrade took effect at period end (P2-09 #33). `limits` are the resolved caps after the change (plan
 * plus active grants), null = unlimited. Tenancy and devices consume it to suspend what no longer fits; billing
 * never reads their tables. Subject: the tenant id.
 */
const Cap = z.number().int().min(0).nullable();
export const SubscriptionDowngradedV1 = defineEvent(
  "billing.subscription.downgraded",
  1,
  z.strictObject({
    tenantId: z.string().min(1).max(64),
    planCode: z.string().min(1).max(64),
    limits: z.strictObject({ branches: Cap, terminals: Cap, users: Cap }),
  }),
);

/** The lifecycle job moved a subscription (trialing/active -> past_due -> grace -> suspended). Subject: the tenant id. */
const LifecycleStatus = z.enum([
  "trialing",
  "active",
  "past_due",
  "grace",
  "suspended",
  "canceled",
]);
export const SubscriptionStatusChangedV1 = defineEvent(
  "billing.subscription.status_changed",
  1,
  z.strictObject({
    tenantId: z.string().min(1).max(64),
    from: LifecycleStatus,
    to: LifecycleStatus,
    /** When the next step happens if nothing is paid: past_due -> grace, grace -> suspended. Null when none. */
    nextStepAt: z.iso.datetime({ offset: true }).nullable(),
  }),
);

/** Grace ends in a few days: told once per grace period, before the suspension. */
export const SubscriptionSuspensionDueV1 = defineEvent(
  "billing.subscription.suspension_due",
  1,
  z.strictObject({
    tenantId: z.string().min(1).max(64),
    suspendsAt: z.iso.datetime({ offset: true }),
  }),
);

export const BILLING_EVENTS = [
  EntitlementsChangedV1,
  SubscriptionStatusChangedV1,
  SubscriptionSuspensionDueV1,
  InvoiceIssuedV1,
  InvoicePaidV1,
  SubscriptionDowngradedV1,
] as const;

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
export * from "./invoices.ts";
