import { z } from "zod";

import { CommandMetaSchema } from "../sales/commands.ts";

/** Quick create from the till (ADR 0027). The device generates the id, so the sale that names it can queue behind it. */
export const CreateCustomerCommandSchema = z.strictObject({
  customerId: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "UUIDv7"),
  displayName: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(1).max(32).optional(),
  email: z.email().max(254).optional(),
  meta: CommandMetaSchema,
});
export type CreateCustomerCommand = z.output<typeof CreateCustomerCommandSchema>;
