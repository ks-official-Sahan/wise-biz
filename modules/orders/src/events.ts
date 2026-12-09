import { defineEvent } from "@wise-biz/contracts";
import { z } from "zod";

/** One topic keyed by tenant, so a quote's and an order's events reach consumers in order. No PII: ids, numbers, amounts, statuses. */
export const ORDERS_TOPIC = "orders";

const minor = z.number().int().min(0);
const status = z.enum([
  "pending",
  "confirmed",
  "picking",
  "packed",
  "ready",
  "completed",
  "cancelled",
]);

export const QuoteCreatedV1 = defineEvent(
  "orders.quote.created",
  1,
  z.object({
    quoteId: z.string(),
    quoteNo: z.number().int(),
    customerId: z.string().nullable(),
    currency: z.string(),
    totalMinor: minor,
    validUntil: z.string(),
  }),
);

export const QuoteConvertedV1 = defineEvent(
  "orders.quote.converted",
  1,
  z.object({
    quoteId: z.string(),
    quoteNo: z.number().int(),
    orderId: z.string(),
    orderNo: z.number().int(),
  }),
);

/** Emitted when the till redeems a quote into a sale (converted_sale_id). Quotes converted to orders emit QuoteConvertedV1. */
export const QuoteRedeemedV1 = defineEvent(
  "orders.quote.redeemed",
  1,
  z.object({
    quoteId: z.string(),
    quoteNo: z.number().int(),
    saleId: z.string(),
  }),
);

export const OrderCreatedV1 = defineEvent(
  "orders.order.created",
  1,
  z.object({
    orderId: z.string(),
    orderNo: z.number().int(),
    channel: z.enum(["counter", "phone", "storefront"]),
    kind: z.enum(["standard", "layaway"]),
    fulfilment: z.enum(["pickup", "delivery"]),
    customerId: z.string().nullable(),
    quoteId: z.string().nullable(),
    branchId: z.string(),
    locationId: z.string(),
    currency: z.string(),
    totalMinor: minor,
    status,
  }),
);

/** `customerId` is there so a notifications consumer can message the customer without reading this module's tables. */
export const OrderStatusChangedV1 = defineEvent(
  "orders.order.status_changed",
  1,
  z.object({
    orderId: z.string(),
    orderNo: z.number().int(),
    customerId: z.string().nullable(),
    from: status,
    to: status,
  }),
);

export const OrderCompletedV1 = defineEvent(
  "orders.order.completed",
  1,
  z.object({
    orderId: z.string(),
    orderNo: z.number().int(),
    customerId: z.string().nullable(),
    outcome: z.enum(["picked_up", "delivered"]),
    currency: z.string(),
    totalMinor: minor,
    paidMinor: minor,
  }),
);

export const OrderCancelledV1 = defineEvent(
  "orders.order.cancelled",
  1,
  z.object({
    orderId: z.string(),
    orderNo: z.number().int(),
    customerId: z.string().nullable(),
    kind: z.enum(["standard", "layaway"]),
    reason: z.enum(["manual", "hold_expired"]),
    refundedMinor: minor,
    retainedMinor: minor,
  }),
);

export const PaymentRecordedV1 = defineEvent(
  "orders.payment.recorded",
  1,
  z.object({
    orderId: z.string(),
    orderNo: z.number().int(),
    paymentId: z.string(),
    kind: z.enum(["deposit", "installment", "balance", "refund"]),
    method: z.enum(["cash", "card", "transfer", "other"]),
    amountMinor: z.number().int(),
    currency: z.string(),
    paidMinor: minor,
    totalMinor: minor,
  }),
);

export const ORDERS_EVENTS = [
  QuoteCreatedV1,
  QuoteConvertedV1,
  QuoteRedeemedV1,
  OrderCreatedV1,
  OrderStatusChangedV1,
  OrderCompletedV1,
  OrderCancelledV1,
  PaymentRecordedV1,
] as const;
