import { z } from "zod";

/** Platform staff only (`/v1/platform/billing/*`). Prices are per month, in minor units, LKR and USD first. */
const FEATURE_KEY = /^[a-z][a-z0-9_.]{0,63}$/;
// No control or format characters: the reason lands in audit rows and logs as one line.
const REASON = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const LIMIT = z.number().int().min(0).max(2_147_483_647);
const UUID = z.string().min(1).max(64);

export const PlanFeatureInput = z
  .strictObject({
    key: z.string().regex(FEATURE_KEY),
    enabled: z.boolean(),
    limit: LIMIT.optional(),
    unlimited: z.boolean().optional(),
  })
  .refine((f) => f.unlimited !== true || f.limit === undefined, {
    message: "unlimited excludes a limit",
    path: ["limit"],
  });
export type PlanFeatureInput = z.infer<typeof PlanFeatureInput>;

export const PLAN_CURRENCIES = ["LKR", "USD"] as const;
export const PlanPriceInput = z.strictObject({
  currency: z.enum(PLAN_CURRENCIES),
  amountMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

/** Full replace: the features and prices sent become the plan's features and prices. */
export const EditPlanBody = z.strictObject({
  reason: REASON,
  features: z.array(PlanFeatureInput).max(64),
  prices: z.array(PlanPriceInput).max(PLAN_CURRENCIES.length),
});
export type EditPlanBody = z.infer<typeof EditPlanBody>;

export const PlanView = z.strictObject({
  code: z.string(),
  name: z.string(),
  billingMode: z.enum(["fixed", "payg"]),
  features: z.array(PlanFeatureInput),
  prices: z.array(PlanPriceInput),
});
export const PlanList = z.strictObject({ items: z.array(PlanView) });
export const EditPlanResult = z.strictObject({
  code: z.string(),
  affectedTenants: z.number().int(),
});

const GrantFields = {
  key: z.string().regex(FEATURE_KEY),
  enabled: z.boolean().default(true),
  limit: LIMIT.optional(),
  unlimited: z.boolean().optional(),
  source: z.enum(["manual", "promo"]),
  reason: REASON,
  startsAt: z.iso.datetime({ offset: true }).optional(),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
};
export const CreateGrantBody = z
  .strictObject({ tenantId: UUID, ...GrantFields })
  .refine((g) => g.unlimited !== true || g.limit === undefined, {
    message: "unlimited excludes a limit",
    path: ["limit"],
  })
  .refine(
    (g) =>
      g.endsAt == null || g.startsAt === undefined || Date.parse(g.endsAt) > Date.parse(g.startsAt),
    { message: "endsAt must be after startsAt", path: ["endsAt"] },
  );
export type CreateGrantBody = z.infer<typeof CreateGrantBody>;

export const EndGrantBody = z.strictObject({ tenantId: UUID, grantId: UUID, reason: REASON });
export type EndGrantBody = z.infer<typeof EndGrantBody>;

/** Total trial (from its start) may not pass 30 days; the server refuses beyond. */
export const ExtendTrialBody = z.strictObject({
  tenantId: UUID,
  days: z.number().int().min(1).max(30),
  reason: REASON,
});
export type ExtendTrialBody = z.infer<typeof ExtendTrialBody>;
export const MAX_TRIAL_DAYS = 30;

/** Pay-as-you-go (ADR 0038): platform staff mark a tenant eligible, then move it. Moving an ineligible tenant is refused. */
export const SetPaygEligibleBody = z.strictObject({
  tenantId: UUID,
  eligible: z.boolean(),
  reason: REASON,
});
export type SetPaygEligibleBody = z.infer<typeof SetPaygEligibleBody>;
export const MoveToPaygBody = z.strictObject({
  tenantId: UUID,
  /** Currency of the monthly usage invoice. */
  currency: z.enum(PLAN_CURRENCIES),
  reason: REASON,
});
export type MoveToPaygBody = z.infer<typeof MoveToPaygBody>;

/** Per-unit prices of the pay-as-you-go plan in one currency, minor units. All three are required: no unpriced rate. */
export const PAYG_PRICE_KEYS = ["sales", "terminal_days", "insights.ai"] as const;
const UNIT_PRICE = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const SetPaygPricesBody = z.strictObject({
  currency: z.enum(PLAN_CURRENCIES),
  prices: z.strictObject({
    sales: UNIT_PRICE,
    terminal_days: UNIT_PRICE,
    "insights.ai": UNIT_PRICE,
  }),
  reason: REASON,
});
export type SetPaygPricesBody = z.infer<typeof SetPaygPricesBody>;

/** Schedules a plan change for the end of the current period (platform staff). Applies at `effectiveAt`, not now. */
export const ScheduleDowngradeBody = z.strictObject({
  tenantId: UUID,
  planCode: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
  reason: REASON,
});
export type ScheduleDowngradeBody = z.infer<typeof ScheduleDowngradeBody>;
export const ScheduleDowngradeResult = z.strictObject({
  planCode: z.string(),
  effectiveAt: z.iso.datetime({ offset: true }),
});

export const GrantView = z.strictObject({
  id: z.string(),
  key: z.string(),
  enabled: z.boolean(),
  limit: z.number().int().nullable(),
  unlimited: z.boolean(),
  source: z.enum(["manual", "promo"]),
  reason: z.string(),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }).nullable(),
});
export type GrantView = z.infer<typeof GrantView>;

export const TenantBillingView = z.strictObject({
  plan: z.strictObject({ code: z.string(), name: z.string() }),
  status: z.enum(["trialing", "active", "past_due", "grace", "suspended", "canceled"]),
  trialEndsAt: z.iso.datetime({ offset: true }).nullable(),
  trialStartedAt: z.iso.datetime({ offset: true }).nullable(),
  grants: z.array(GrantView),
});
export type TenantBillingView = z.infer<typeof TenantBillingView>;

export const TrialExtendResult = z.strictObject({ trialEndsAt: z.iso.datetime({ offset: true }) });

/** Manual suspend or reactivate by platform staff (story 16). The reason is required and lands in the audit row. */
export const SetSubscriptionStateBody = z.strictObject({ tenantId: UUID, reason: REASON });
export type SetSubscriptionStateBody = z.infer<typeof SetSubscriptionStateBody>;

/** Platform settings (story 12): the VAT rate and the lifecycle day counts. Ranges are sane bounds, not business rules. */
export const PLATFORM_SETTING_RANGES = {
  vat_rate_bps: [0, 10_000],
  invoice_due_days: [1, 90],
  past_due_days: [0, 90],
  grace_days: [1, 180],
  suspension_notice_days: [0, 90],
  grant_notice_first_days: [0, 90],
  grant_notice_final_days: [0, 90],
} as const;
const settingField = (k: keyof typeof PLATFORM_SETTING_RANGES) =>
  z.number().int().min(PLATFORM_SETTING_RANGES[k][0]).max(PLATFORM_SETTING_RANGES[k][1]).optional();
export const SetSettingsBody = z
  .strictObject({
    vat_rate_bps: settingField("vat_rate_bps"),
    invoice_due_days: settingField("invoice_due_days"),
    past_due_days: settingField("past_due_days"),
    grace_days: settingField("grace_days"),
    suspension_notice_days: settingField("suspension_notice_days"),
    grant_notice_first_days: settingField("grant_notice_first_days"),
    grant_notice_final_days: settingField("grant_notice_final_days"),
    reason: REASON,
  })
  .refine(
    (b) => Object.keys(b).some((k) => k !== "reason" && b[k as keyof typeof b] !== undefined),
    {
      message: "set at least one setting",
    },
  );
export type SetSettingsBody = z.infer<typeof SetSettingsBody>;

/** Undo one restorable platform write from its snapshot (ADR 0054). */
export const RestoreSnapshotBody = z.strictObject({
  tenantId: UUID,
  snapshotId: z.uuid(),
  reason: REASON,
});
export type RestoreSnapshotBody = z.infer<typeof RestoreSnapshotBody>;
