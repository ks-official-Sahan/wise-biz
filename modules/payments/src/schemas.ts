import { z } from "@hono/zod-openapi";

const Currency = z.string().regex(/^[A-Z]{3}$/);
const Minor = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const STATES = ["created", "pending", "succeeded", "failed", "canceled"] as const;

export const CreateIntentSchema = z.object({
  orderId: z.uuid().optional(),
  amountMinor: Minor.optional(),
  currency: Currency.optional(),
  method: z.enum(["card_online", "qr"]),
});
export type CreateIntent = z.infer<typeof CreateIntentSchema>;

export const EmptyBody = z.object({}).strict();
export const RefundBodySchema = z.object({ amountMinor: Minor, reason: z.literal("manual") });
export type RefundBody = z.infer<typeof RefundBodySchema>;

export const IdParam = z.object({ id: z.uuid() });
export const ProviderParam = z.object({ provider: z.string().min(1).max(32) });

export const IntentListQuery = z.object({
  orderId: z.uuid().optional(),
  state: z.enum(STATES).optional(),
  after: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type IntentListQueryT = z.infer<typeof IntentListQuery>;

export const IntentSchema = z.object({
  id: z.string(),
  orderId: z.string().nullable(),
  state: z.enum(STATES),
  method: z.enum(["card_online", "qr"]),
  amountMinor: z.number().int(),
  currency: z.string(),
  capturedMinor: z.number().int(),
  refundedMinor: z.number().int(),
  redirectUrl: z.string().nullable(),
  qrPayload: z.string().nullable(),
  cardBrand: z.string().nullable(),
  cardLast4: z.string().nullable(),
  failureCode: z.string().nullable(),
  expiresAt: z.string(),
  createdAt: z.string(),
});
export type IntentView = z.infer<typeof IntentSchema>;

export const IntentPageSchema = z.object({
  items: z.array(IntentSchema),
  nextCursor: z.string().nullable(),
});

export const RefundSchema = z.object({
  id: z.string(),
  intentId: z.string(),
  amountMinor: z.number().int(),
  reason: z.string(),
  state: z.enum(["pending", "succeeded", "failed"]),
});
