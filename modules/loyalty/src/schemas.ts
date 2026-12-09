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
export const SettingsView = LoyaltySettings.extend({ version: z.number().int().min(0) }).meta({
  id: "LoyaltySettingsView",
});
export const SettingsInput = LoyaltySettings.omit({ version: true }).meta({
  id: "LoyaltySettingsInput",
});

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
