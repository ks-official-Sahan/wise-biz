import { z } from "zod";

import { ADVANCE_TARGETS, ORDER_STATUSES } from "./domain/order.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = z.string().regex(UUID_RE, "UUID");
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), "not a date");
const posQty = z
  .string()
  .regex(/^(?!0+(\.0+)?$)\d{1,9}(\.\d{1,4})?$/, "positive quantity, 4 places max");
const amount = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const page = {
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after: z.string().max(64).optional(),
};

const lines = z
  .array(z.object({ variantId: uuid, qty: posQty }))
  .min(1)
  .max(200)
  .refine((ls) => new Set(ls.map((l) => l.variantId)).size === ls.length, {
    message: "A variant can appear on one line only.",
  });

export const IdParam = z.object({ id: uuid });
/** Action endpoints take an empty object: the mutation helper always reads a JSON body. */
export const EmptyBody = z.object({}).strict().meta({ id: "OrdersEmptyBody" });

// --- Quotes ---

export const CreateQuoteSchema = z
  .object({
    branchId: uuid,
    locationId: uuid,
    customerId: uuid.nullable().default(null),
    priceListId: uuid,
    validUntil: date.optional(),
    notes: z.string().max(2000).default(""),
    lines,
  })
  .meta({ id: "CreateQuote" });

export const PatchQuoteSchema = z
  .object({
    notes: z.string().max(2000).optional(),
    validUntil: date.optional(),
    lines: lines.optional(),
  })
  .refine((b) => b.notes !== undefined || b.validUntil !== undefined || b.lines !== undefined, {
    message: "Nothing to change.",
  })
  .meta({ id: "PatchQuote" });

/** What the order needs that a quote does not carry. */
export const ConvertQuoteSchema = z
  .object({
    channel: z.enum(["counter", "phone", "storefront"]).default("counter"),
    fulfilment: z.enum(["pickup", "delivery"]).default("pickup"),
    deliveryAddressId: uuid.nullable().default(null),
  })
  .refine((b) => b.fulfilment === "pickup" || b.deliveryAddressId !== null, {
    message: "Delivery needs an address.",
    path: ["deliveryAddressId"],
  })
  .meta({ id: "ConvertQuote" });

export const QuoteListQuery = z.object({
  ...page,
  status: z.enum(["draft", "sent", "accepted", "expired", "cancelled", "converted"]).optional(),
});

// --- Orders ---

const Pay = z.object({
  amountMinor: amount,
  method: z.enum(["cash", "card", "transfer", "other"]),
  reference: z.string().max(80).default(""),
});

export const CreateOrderSchema = z
  .object({
    channel: z.enum(["counter", "phone", "storefront"]),
    kind: z.enum(["standard", "layaway"]).default("standard"),
    fulfilment: z.enum(["pickup", "delivery"]).default("pickup"),
    branchId: uuid,
    locationId: uuid,
    customerId: uuid.nullable().default(null),
    deliveryAddressId: uuid.nullable().default(null),
    priceListId: uuid,
    notes: z.string().max(2000).default(""),
    lines,
    /** Layaway only: the first payment, and how many instalments the rest is split into. */
    deposit: Pay.optional(),
    instalments: z.number().int().min(1).max(24).default(3),
  })
  .superRefine((b, ctx) => {
    if (b.kind === "layaway" && b.deposit === undefined)
      ctx.addIssue({ code: "custom", path: ["deposit"], message: "A layaway needs a deposit." });
    if (b.kind === "standard" && b.deposit !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["deposit"],
        message: "Only a layaway takes a deposit.",
      });
    if (b.kind === "layaway" && b.customerId === null)
      ctx.addIssue({
        code: "custom",
        path: ["customerId"],
        message: "A layaway needs a customer.",
      });
    if (b.fulfilment === "delivery" && b.deliveryAddressId === null)
      ctx.addIssue({
        code: "custom",
        path: ["deliveryAddressId"],
        message: "Delivery needs an address.",
      });
  })
  .meta({ id: "CreateOrder" });

export const AdvanceSchema = z.object({ to: z.enum(ADVANCE_TARGETS) }).meta({ id: "AdvanceOrder" });
export const CompleteSchema = z
  .object({ outcome: z.enum(["picked_up", "delivered"]) })
  .meta({ id: "CompleteOrder" });
export const PaymentSchema = Pay.extend({
  kind: z.enum(["deposit", "installment", "balance"]),
}).meta({ id: "RecordPayment" });

export const OrderListQuery = z.object({
  ...page,
  status: z.enum(ORDER_STATUSES).optional(),
  channel: z.enum(["counter", "phone", "storefront"]).optional(),
});

// --- Settings ---

export const SettingsInputSchema = z
  .object({
    quoteValidDays: z.number().int().min(1).max(365),
    reservationTtlMinutes: z.number().int().min(1).max(10080),
    layawayMinDepositBps: z.number().int().min(0).max(10_000),
    layawayCancelFeeBps: z.number().int().min(0).max(10_000),
    layawayMaxDays: z.number().int().min(1).max(365),
  })
  .meta({ id: "OrdersSettingsInput" });

/** version 0 = never saved (defaults); send it back as If-Match on PUT. */
export const SettingsSchema = SettingsInputSchema.extend({
  version: z.number().int().min(0),
}).meta({ id: "OrdersSettings" });

// --- Responses ---

const LineSchema = z.object({
  line: z.number().int(),
  variantId: z.string(),
  qty: z.string(),
  unitPriceMinor: z.number().int(),
  discountMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
});

export const QuoteSchema = z
  .object({
    id: z.string(),
    quoteNo: z.number().int(),
    quoteRef: z.string(),
    status: z.enum(["draft", "sent", "accepted", "expired", "cancelled", "converted"]),
    branchId: z.string(),
    locationId: z.string(),
    customerId: z.string().nullable(),
    priceListId: z.string(),
    currency: z.string(),
    validUntil: z.string(),
    notes: z.string(),
    discountMinor: z.number().int(),
    taxMinor: z.number().int(),
    totalMinor: z.number().int(),
    convertedOrderId: z.string().nullable(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
    lines: z.array(LineSchema),
  })
  .meta({ id: "Quote" });

export const QuotePageSchema = z
  .object({ items: z.array(QuoteSchema), nextCursor: z.string().nullable() })
  .meta({ id: "QuotePage" });

const PaymentRow = z.object({
  id: z.string(),
  kind: z.enum(["deposit", "installment", "balance", "refund"]),
  amountMinor: z.number().int(),
  method: z.enum(["cash", "card", "transfer", "other"]),
  reference: z.string(),
  recordedAt: z.string(),
});

export const OrderSchema = z
  .object({
    id: z.string(),
    orderNo: z.number().int(),
    orderRef: z.string(),
    channel: z.enum(["counter", "phone", "storefront"]),
    kind: z.enum(["standard", "layaway"]),
    fulfilment: z.enum(["pickup", "delivery"]),
    status: z.enum(ORDER_STATUSES),
    outcome: z.enum(["picked_up", "delivered"]).nullable(),
    branchId: z.string(),
    locationId: z.string(),
    customerId: z.string().nullable(),
    deliveryAddressId: z.string().nullable(),
    quoteId: z.string().nullable(),
    priceListId: z.string(),
    currency: z.string(),
    discountMinor: z.number().int(),
    taxMinor: z.number().int(),
    totalMinor: z.number().int(),
    paidMinor: z.number().int(),
    cancelRefundMinor: z.number().int(),
    holdExpiresAt: z.string().nullable(),
    notes: z.string(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
    lines: z.array(LineSchema),
    payments: z.array(PaymentRow),
    schedule: z.array(
      z.object({ seq: z.number().int(), dueOn: z.string(), amountMinor: z.number().int() }),
    ),
  })
  .meta({ id: "Order" });

export const OrderPageSchema = z
  .object({ items: z.array(OrderSchema), nextCursor: z.string().nullable() })
  .meta({ id: "OrderPage" });

/** Terminal reads (signed): a quote is found by its number (Q-000123 is 123). */
/** The number as printed (Q-000123) or bare digits; customers read it off the PDF. */
export const QuoteNoParam = z.object({
  no: z
    .string()
    .regex(/^(?:[Qq]-?)?\d{1,9}$/)
    .transform((s) => Number(s.replace(/\D/g, "")))
    .pipe(z.number().int().min(1)),
});

const TerminalLine = z.object({
  variantId: z.string(),
  name: z.string(),
  qty: z.string(),
  unitPriceMinor: z.number().int(),
  totalMinor: z.number().int(),
});
export const TerminalQueueSchema = z
  .object({
    items: z.array(
      z.object({
        id: z.string(),
        orderNo: z.number().int(),
        orderRef: z.string(),
        status: z.enum(ORDER_STATUSES),
        fulfilment: z.enum(["pickup", "delivery"]),
        kind: z.enum(["standard", "layaway"]),
        currency: z.string(),
        paidMinor: z.number().int(),
        totalMinor: z.number().int(),
        lines: z.array(TerminalLine),
      }),
    ),
  })
  .meta({ id: "TerminalOrderQueue" });

export const TerminalQuoteSchema = z
  .object({
    id: z.string(),
    quoteNo: z.number().int(),
    quoteRef: z.string(),
    status: z.enum(["sent", "accepted"]),
    validUntil: z.string(),
    currency: z.string(),
    totalMinor: z.number().int(),
    lines: z.array(TerminalLine),
  })
  .meta({ id: "TerminalQuote" });

/** Customer message history for one order or quote (console timeline). No contact details: see migration 0002. */
export const MessagePageSchema = z
  .object({
    items: z.array(
      z.object({
        id: z.string(),
        kind: z.enum([
          "quote_sent",
          "order_confirmed",
          "order_ready",
          "order_completed",
          "order_cancelled",
        ]),
        subject: z.string(),
        body: z.string(),
        status: z.enum(["pending", "sending", "sent", "failed", "skipped"]),
        createdAt: z.string(),
        sentAt: z.string().nullable(),
      }),
    ),
  })
  .meta({ id: "OrderMessagePage" });
