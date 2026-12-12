import { z } from "zod";

import { CommandMetaSchema } from "../sales/commands.ts";

/**
 * Stock-count scans from the till. Applied through sync push like sales; the server checks the count's location against
 * the terminal's branch and the operator's counts:write permission. Scan ids make a re-sent scan a no-op.
 */
const uuid7 = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "UUIDv7");
const positive = z
  .string()
  .regex(/^\d{1,14}(\.\d{1,4})?$/, "decimal, up to 4 places")
  .refine((s) => /[1-9]/.test(s), "must be > 0");

export const CountScansCommandSchema = z
  .strictObject({
    countId: uuid7,
    operatorId: uuid7,
    scans: z
      .array(
        z.strictObject({
          id: uuid7,
          variantId: uuid7,
          batchId: uuid7.nullable(),
          qty: positive,
          scannedAt: z.iso.datetime({ offset: true }),
        }),
      )
      .min(1)
      .max(200),
    meta: CommandMetaSchema,
  })
  .superRefine((b, ctx) => {
    if (new Set(b.scans.map((s) => s.id)).size !== b.scans.length) {
      ctx.addIssue({ code: "custom", path: ["scans"], message: "duplicate scan id" });
    }
  });
export type CountScansCommand = z.output<typeof CountScansCommandSchema>;
