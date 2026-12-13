import { defineEvent } from "@wise-biz/contracts";
import { z } from "zod";

/** One topic keyed by tenant, so an intent's and its refunds' events reach consumers in order. Ids, amounts, currency, state, reason only: no card data, no PII. */
export const PAYMENTS_TOPIC = "payments";

const minor = z.number().int().min(0);
const base = {
  intentId: z.string(),
  orderId: z.string().nullable(),
  amountMinor: minor,
  currency: z.string(),
};

export const IntentCreatedV1 = defineEvent(
  "payments.intent.created",
  1,
  z.object({ ...base, method: z.enum(["card_online", "qr"]), state: z.literal("created") }),
);
export const IntentSucceededV1 = defineEvent(
  "payments.intent.succeeded",
  1,
  z.object({ ...base, capturedMinor: minor, state: z.literal("succeeded") }),
);
export const IntentFailedV1 = defineEvent(
  "payments.intent.failed",
  1,
  z.object({ ...base, failureCode: z.string().nullable(), state: z.literal("failed") }),
);
export const IntentCanceledV1 = defineEvent(
  "payments.intent.canceled",
  1,
  z.object({ ...base, failureCode: z.string().nullable(), state: z.literal("canceled") }),
);

/** A POS sale bound a terminal capture (inside the synced sale's tx). */
export const IntentClaimedV1 = defineEvent(
  "payments.intent.claimed",
  1,
  z.object({ intentId: z.string(), saleId: z.string(), amountMinor: minor, currency: z.string() }),
);

const refund = {
  refundId: z.string(),
  intentId: z.string(),
  amountMinor: minor,
  currency: z.string(),
};
export const RefundRequestedV1 = defineEvent(
  "payments.refund.requested",
  1,
  z.object({
    ...refund,
    reason: z.enum([
      "manual",
      "late_capture",
      "mismatch",
      "order_closed",
      "sale_voided",
      "sale_returned",
    ]),
  }),
);
export const RefundSucceededV1 = defineEvent("payments.refund.succeeded", 1, z.object(refund));
export const RefundFailedV1 = defineEvent("payments.refund.failed", 1, z.object(refund));

export const SettlementReconciledV1 = defineEvent(
  "payments.settlement.reconciled",
  1,
  z.object({
    day: z.string(),
    provider: z.string(),
    lines: minor,
    matched: minor,
    issuesOpened: minor,
  }),
);

export const ReconIssueOpenedV1 = defineEvent(
  "payments.recon_issue.opened",
  1,
  z.object({ issueId: z.string(), kind: z.string(), intentId: z.string().nullable() }),
);

export const ReconIssueResolvedV1 = defineEvent(
  "payments.recon_issue.resolved",
  1,
  z.object({ issueId: z.string(), kind: z.string(), intentId: z.string().nullable() }),
);

/** Staff shared a pay link for an order (P2-08b-4). The link code is a bearer secret: never in the event. */
export const PaymentLinkCreatedV1 = defineEvent(
  "payments.link.created",
  1,
  z.object({
    linkId: z.string(),
    orderId: z.string(),
    amountMinor: minor.nullable(),
    currency: z.string(),
    expiresAt: z.string(),
  }),
);

/** Staff revoked a pay link; its public page now answers "not found". Subject: the link id. */
export const PaymentLinkRevokedV1 = defineEvent(
  "payments.link.revoked",
  1,
  z.object({ linkId: z.string(), orderId: z.string() }),
);

export const PAYMENT_EVENTS = [
  IntentCreatedV1,
  IntentSucceededV1,
  IntentFailedV1,
  IntentCanceledV1,
  IntentClaimedV1,
  RefundRequestedV1,
  RefundSucceededV1,
  RefundFailedV1,
  SettlementReconciledV1,
  ReconIssueOpenedV1,
  ReconIssueResolvedV1,
  PaymentLinkCreatedV1,
  PaymentLinkRevokedV1,
] as const;
