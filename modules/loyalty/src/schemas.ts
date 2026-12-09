import {
  AdjustRequest,
  Currency,
  LoyaltyAccount,
  LoyaltyLedgerPage,
  LoyaltyRedemption,
  LoyaltyReward,
  LoyaltySettings,
  LoyaltyTier,
  ResolveRedemptionRequest,
  Cursor,
  Uuid7,
} from "@wise-biz/contracts";
import { z } from "zod";

export {
  AdjustRequest,
  LoyaltyAccount,
  LoyaltyLedgerPage,
  LoyaltyRedemption,
  LoyaltyReward,
  LoyaltyTier,
  ResolveRedemptionRequest,
};

const limit = z.coerce.number().int().min(1).max(200).default(50);

export const CustomerParam = z.object({ customerId: Uuid7 });
export const IdParam = z.object({ id: Uuid7 });
export const LedgerQuery = z.object({ limit, after: Cursor.optional() });
export const FlaggedQuery = z.object({
  flagged: z.literal("true"),
  limit,
  after: Cursor.optional(),
});

/** Version 0 = a program that was never configured (nothing is stored until the first PUT). */
const INT4_MAX = 2_147_483_647;
/** Operator points (ADR 0029 decision 4): opt-in, off by default. Defaults let older clients PUT without them. */
const OperatorRules = {
  operatorPointsEnabled: z.boolean(),
  operatorMinorPerPoint: z.number().int().min(1).max(INT4_MAX),
  upsellLineThreshold: z.number().int().min(1).max(INT4_MAX),
  upsellBonusPoints: z.number().int().min(0).max(INT4_MAX),
  lowVoidBonusPoints: z.number().int().min(0).max(INT4_MAX),
  /** Void rate cap (voids / sales, in bps) for the monthly low-void bonus. */
  lowVoidMaxBps: z.number().int().min(0).max(10_000),
};
export const OPERATOR_DEFAULTS = {
  operatorPointsEnabled: false,
  operatorMinorPerPoint: 100,
  upsellLineThreshold: 5,
  upsellBonusPoints: 0,
  lowVoidBonusPoints: 0,
  lowVoidMaxBps: 200,
};
export const SettingsView = LoyaltySettings.extend({
  version: z.number().int().min(0),
  ...OperatorRules,
}).meta({
  id: "LoyaltySettingsView",
});
export const SettingsInput = LoyaltySettings.omit({ version: true })
  .extend({
    operatorPointsEnabled: OperatorRules.operatorPointsEnabled.default(false),
    operatorMinorPerPoint: OperatorRules.operatorMinorPerPoint.default(100),
    upsellLineThreshold: OperatorRules.upsellLineThreshold.default(5),
    upsellBonusPoints: OperatorRules.upsellBonusPoints.default(0),
    lowVoidBonusPoints: OperatorRules.lowVoidBonusPoints.default(0),
    lowVoidMaxBps: OperatorRules.lowVoidMaxBps.default(200),
  })
  .meta({ id: "LoyaltySettingsInput" });

/** Leaderboard: one branch, one UTC month ("YYYY-MM"). Points only. */
export const LeaderboardQuery = z.object({
  branchId: Uuid7,
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
});
export const LeaderboardView = z
  .object({
    items: z.array(
      z.object({
        operatorId: Uuid7,
        points: z.number().int().min(0),
        rank: z.number().int().min(1),
      }),
    ),
  })
  .meta({ id: "LoyaltyLeaderboard" });

export const RedemptionPage = z
  .object({ items: z.array(LoyaltyRedemption), nextCursor: Cursor.nullable() })
  .meta({ id: "LoyaltyRedemptionPage" });
export const TierList = z.object({ items: z.array(LoyaltyTier) }).meta({ id: "LoyaltyTierList" });
export const RewardList = z
  .object({ items: z.array(LoyaltyReward) })
  .meta({ id: "LoyaltyRewardList" });

export const AdjustResponse = z
  .object({ adjustmentId: Uuid7, points: z.number().int(), balanceAfter: z.number().int() })
  .meta({ id: "LoyaltyAdjustResponse" });

export const CreateTier = LoyaltyTier.extend({ id: Uuid7.optional() }).meta({
  id: "LoyaltyCreateTier",
});
export const PatchTier = LoyaltyTier.omit({ id: true })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "give at least one field")
  .meta({ id: "LoyaltyPatchTier" });

export const CreateReward = LoyaltyReward.omit({ id: true, version: true })
  .extend({ id: Uuid7.optional(), active: z.boolean().default(true), currency: Currency })
  .meta({ id: "LoyaltyCreateReward" });
export const PatchReward = LoyaltyReward.omit({ id: true, version: true })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "give at least one field")
  .meta({ id: "LoyaltyPatchReward" });

const earnBps = z.number().int().min(10_000).max(100_000);
const instant = z.iso.datetime({ offset: true });
const windowOk = (v: {
  startsAt?: string | null | undefined;
  endsAt?: string | null | undefined;
}) => v.startsAt == null || v.endsAt == null || Date.parse(v.endsAt) > Date.parse(v.startsAt);
const WINDOW_MSG = "endsAt must be after startsAt";

export const EarnRule = z
  .object({
    id: Uuid7,
    kind: z.enum(["category", "promotion"]),
    targetId: Uuid7,
    multiplierBps: earnBps,
    startsAt: instant.nullable(),
    endsAt: instant.nullable(),
    active: z.boolean(),
    version: z.number().int().min(1),
  })
  .meta({ id: "LoyaltyEarnRule" });
export const EarnRuleList = z
  .object({ items: z.array(EarnRule) })
  .meta({ id: "LoyaltyEarnRuleList" });
export const CreateEarnRule = EarnRule.omit({ id: true, version: true })
  .extend({
    id: Uuid7.optional(),
    startsAt: instant.nullable().default(null),
    endsAt: instant.nullable().default(null),
    active: z.boolean().default(true),
  })
  .strict()
  .refine(windowOk, WINDOW_MSG)
  .meta({ id: "LoyaltyCreateEarnRule" });
export const PatchEarnRule = EarnRule.pick({
  multiplierBps: true,
  startsAt: true,
  endsAt: true,
  active: true,
})
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, "give at least one field")
  .refine(windowOk, WINDOW_MSG)
  .meta({ id: "LoyaltyPatchEarnRule" });
