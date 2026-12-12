import { z } from "zod";

import { CommandMetaSchema } from "../sales/commands.ts";

/**
 * Receive a dispatched stock transfer at the till. Applied through sync push like sales; the server checks the
 * transfer's destination against the terminal's branch and the operator's procurement:receive permission. `version` is
 * the one the dispatched transfer reached the till with, so a transfer changed since then is refused, not overwritten.
 * Every line of the transfer is listed (0 when nothing arrived).
 */
const uuid7 = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "UUIDv7");

export const ReceiveTransferCommandSchema = z
  .strictObject({
    transferId: uuid7,
    operatorId: uuid7,
    version: z.number().int().min(1),
    lines: z
      .array(
        z.strictObject({
          line: z.number().int().min(1),
          receivedQty: z.string().regex(/^\d{1,9}(\.\d{1,4})?$/, "quantity, 4 places max"),
        }),
      )
      .min(1)
      .max(500),
    meta: CommandMetaSchema,
  })
  .superRefine((b, ctx) => {
    if (new Set(b.lines.map((l) => l.line)).size !== b.lines.length) {
      ctx.addIssue({ code: "custom", path: ["lines"], message: "each line once" });
    }
  });
export type ReceiveTransferCommand = z.output<typeof ReceiveTransferCommandSchema>;
