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

/** A POS terminal's QR tender: the terminal picks the id (UUIDv7) offline-safe and retries with it. */
export const TerminalIntentSchema = z
  .object({
    id: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "UUIDv7"),
    amountMinor: Minor,
    currency: Currency,
  })
  .strict();
export type TerminalIntent = z.infer<typeof TerminalIntentSchema>;

/** A pay link for an order: the whole balance due when it is opened, or a fixed part of it. */
export const CreateLinkSchema = z
  .object({ orderId: z.uuid(), amountMinor: Minor.optional() })
  .strict();
export type CreateLink = z.infer<typeof CreateLinkSchema>;

export const LinkSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  code: z.string(),
  url: z.string(),
  amountMinor: z.number().int().nullable(),
  currency: z.string(),
  expiresAt: z.string(),
});

export const LinkListQuery = z.object({ orderId: z.uuid() });
export const LinkViewSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  amountMinor: z.number().int().nullable(),
  expiresAt: z.string(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  status: z.enum(["active", "expired", "revoked"]),
});
export type LinkView = z.infer<typeof LinkViewSchema>;
export const LinkListSchema = z.object({ items: z.array(LinkViewSchema) });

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

export const DayParam = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

const Count = z.object({ count: z.number().int(), minor: z.number().int() });
export const ReconDaySchema = z.object({
  day: z.string(),
  lastImportedAt: z.string().nullable(),
  currencies: z.array(
    z.object({
      currency: z.string(),
      captured: Count,
      settled: Count,
      refundsSettledMinor: z.number().int(),
      issuesOpen: z.number().int(),
    }),
  ),
});
export type ReconDay = z.infer<typeof ReconDaySchema>;

export const ISSUE_KINDS = [
  "missing_capture",
  "missing_refund",
  "unexpected_capture",
  "unexpected_refund",
  "amount_mismatch",
  "refund_state_mismatch",
  "unclaimed_capture",
  "refund_stuck",
] as const;

export const IssueListQuery = z.object({
  status: z.enum(["open", "resolved"]).optional(),
  after: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type IssueListQueryT = z.infer<typeof IssueListQuery>;

export const IssueSchema = z.object({
  id: z.string(),
  kind: z.enum(ISSUE_KINDS),
  subjectId: z.string(),
  intentId: z.string().nullable(),
  expectedMinor: z.number().int().nullable(),
  settledMinor: z.number().int().nullable(),
  currency: z.string().nullable(),
  status: z.enum(["open", "resolved"]),
  note: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
  version: z.number().int(),
});
export type IssueView = z.infer<typeof IssueSchema>;

export const IssuePageSchema = z.object({
  items: z.array(IssueSchema),
  nextCursor: z.string().nullable(),
});

export const ResolveBodySchema = z.object({
  note: z.string().trim().min(1).max(500),
  /** Optional optimistic guard: resolve only if the issue is still at this version. */
  version: z.number().int().positive().optional(),
});
export type ResolveBody = z.infer<typeof ResolveBodySchema>;
