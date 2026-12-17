import { z } from "zod";

import { defineEvent } from "../events/index.ts";

import { PLAN_CURRENCIES } from "./platform.ts";

/** Platform invoices (ADR 0039). Money is integer minor units + ISO 4217 code. */
const REASON = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const ID = z.string().min(1).max(64);

/** Staff issues one invoice for the tenant's plan, priced in `currency` (the tenant's base currency). */
export const IssueInvoiceBody = z.strictObject({
  tenantId: ID,
  currency: z.enum(PLAN_CURRENCIES),
  reason: REASON,
});
export type IssueInvoiceBody = z.infer<typeof IssueInvoiceBody>;

/** Staff confirms a bank transfer arrived. `reference` is the bank's own reference. */
export const MarkPaidBody = z.strictObject({
  tenantId: ID,
  invoiceId: ID,
  reference: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  reason: REASON,
});
export type MarkPaidBody = z.infer<typeof MarkPaidBody>;

/** Owner upgrades to a dearer plan now; the tenant is billed the prorated difference for the rest of the period. */
export const UpgradeBody = z.strictObject({
  planCode: z.string().min(1).max(64),
  currency: z.enum(PLAN_CURRENCIES),
});
export type UpgradeBody = z.infer<typeof UpgradeBody>;

export const InvoiceView = z.strictObject({
  id: z.string(),
  number: z.number().int().min(1),
  /** Printed number, `INV-000001`. */
  label: z.string(),
  status: z.enum(["open", "paid"]),
  currency: z.string(),
  subtotalMinor: z.number().int(),
  vatRateBps: z.number().int(),
  vatMinor: z.number().int(),
  totalMinor: z.number().int(),
  issuedAt: z.iso.datetime({ offset: true }),
  dueAt: z.iso.datetime({ offset: true }),
  periodStart: z.iso.datetime({ offset: true }),
  periodEnd: z.iso.datetime({ offset: true }),
  paidAt: z.iso.datetime({ offset: true }).nullable(),
  paidVia: z.enum(["pay_link", "bank_transfer"]).nullable(),
});
export type InvoiceView = z.infer<typeof InvoiceView>;
export const InvoiceList = z.strictObject({
  items: z.array(InvoiceView),
  nextCursor: z.number().int().nullable(),
});
export const PayLinkView = z.strictObject({ url: z.url() });

export const invoiceLabel = (n: number): string => `INV-${String(n).padStart(6, "0")}`;

export const InvoiceIssuedV1 = defineEvent(
  "billing.invoice.issued",
  1,
  z.strictObject({
    tenantId: z.string().min(1).max(64),
    invoiceId: z.string().min(1).max(64),
    number: z.number().int().min(1),
    currency: z.string(),
    totalMinor: z.number().int(),
    dueAt: z.iso.datetime({ offset: true }),
  }),
);
export const InvoicePaidV1 = defineEvent(
  "billing.invoice.paid",
  1,
  z.strictObject({
    tenantId: z.string().min(1).max(64),
    invoiceId: z.string().min(1).max(64),
    number: z.number().int().min(1),
    via: z.enum(["pay_link", "bank_transfer"]),
  }),
);
