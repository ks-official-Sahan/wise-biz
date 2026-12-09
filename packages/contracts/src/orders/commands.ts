import { z } from "zod";

import { CommandMetaSchema } from "../sales/commands.ts";

/**
 * Order and quote commands from the till (P2-06d, ADR 0030). Applied through sync push like sales; the server checks the
 * order's branch against the terminal and the operator's permission (orders:fulfil, or sales:sell for redeem).
 */
const uuid7 = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "UUIDv7");

export const ADVANCE_ORDER_TARGETS = ["picking", "packed", "ready"] as const;

export const AdvanceOrderCommandSchema = z.strictObject({
  orderId: uuid7,
  operatorId: uuid7,
  to: z.enum(ADVANCE_ORDER_TARGETS),
  meta: CommandMetaSchema,
});
export type AdvanceOrderCommand = z.output<typeof AdvanceOrderCommandSchema>;

export const CompleteOrderCommandSchema = z.strictObject({
  orderId: uuid7,
  operatorId: uuid7,
  outcome: z.enum(["picked_up", "delivered"]),
  meta: CommandMetaSchema,
});
export type CompleteOrderCommand = z.output<typeof CompleteOrderCommandSchema>;

/** Marks a quote converted once the sale that carried its lines is recorded; queued right after complete_sale. */
export const RedeemQuoteCommandSchema = z.strictObject({
  quoteId: uuid7,
  saleId: uuid7,
  operatorId: uuid7,
  meta: CommandMetaSchema,
});
export type RedeemQuoteCommand = z.output<typeof RedeemQuoteCommandSchema>;
