import { z } from "zod";

import { Currency, Timestamp, Uuid7, pageOf } from "../common/index.ts";

import { RedemptionFlag } from "./events.ts";

/** HTTP DTOs for /v1/loyalty. Money is integer minor units, points are integers. */
const points = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
/** Postgres int4 ceiling: the settings and tier columns are int4, so a bigger value would be a 500. */
const INT4_MAX = 2_147_483_647;
const minor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const LoyaltyAccount = z
  .strictObject({
    customerId: Uuid7,
    status: z.enum(["active", "closed"]),
    balance: z.number().int(),
    lifetimeEarned: z.number().int(),
    tierId: Uuid7.nullable(),
    version: z.number().int().min(0),
  })
  .meta({ id: "LoyaltyAccount" });

export const LoyaltyLedgerEntry = z
  .strictObject({
    id: Uuid7,
    entryKind: z.enum([
      "earn",
      "redeem",
      "reverse_earn",
      "reverse_redeem",
      "expire",
      "adjust",
      "erase",
      "merge_out",
      "merge_in",
      "roundup",
      "reverse_roundup",
    ]),
    points: z.number().int(),
    sourceType: z.string(),
    sourceId: Uuid7,
    occurredAt: Timestamp,
    expiresAt: Timestamp.nullable(),
  })
  .meta({ id: "LoyaltyLedgerEntry" });
export const LoyaltyLedgerPage = pageOf(LoyaltyLedgerEntry).meta({ id: "LoyaltyLedgerPage" });

export const RedeemRequest = z
  .strictObject({
    /** Client UUIDv7: the idempotency key and the redemption id. */
    id: Uuid7,
    customerId: Uuid7,
    /** The POS pre-generates the sale id; settlement matches on it when the sale completes. */
    saleId: Uuid7,
    points: points.optional(),
    rewardId: Uuid7.optional(),
  })
  .refine((v) => (v.points === undefined) !== (v.rewardId === undefined), "give points or rewardId")
  .meta({ id: "LoyaltyRedeemRequest" });
export const RedeemResponse = z
  .strictObject({
    redemptionId: Uuid7,
    points,
    valueMinor: minor,
    balanceAfter: z.number().int(),
  })
  .meta({ id: "LoyaltyRedeemResponse" });

export const AdjustRequest = z
  .strictObject({
    id: Uuid7,
    customerId: Uuid7,
    points: z
      .number()
      .int()
      .min(-Number.MAX_SAFE_INTEGER)
      .max(Number.MAX_SAFE_INTEGER)
      .refine((n) => n !== 0, "must not be 0"),
    reason: z.string().trim().min(1).max(500),
  })
  .meta({ id: "LoyaltyAdjustRequest" });

export const LoyaltySettings = z
  .strictObject({
    enabled: z.boolean(),
    currency: Currency,
    earnMinorPerPoint: z.number().int().min(1).max(INT4_MAX),
    pointValueMinor: z.number().int().min(1).max(INT4_MAX),
    expiryMonths: z.number().int().min(1).max(120).nullable(),
    offlineCapBps: z.number().int().min(0).max(10_000),
    /** Money minor units (converted to points with pointValueMinor); null = no maximum. */
    offlineCapMaxMinor: minor.nullable(),
    pendingTtlMinutes: z.number().int().min(1).max(43_200), // 30 days
    version: z.number().int().min(1),
  })
  .meta({ id: "LoyaltySettings" });

export const LoyaltyTier = z
  .strictObject({
    id: Uuid7,
    name: z.string().trim().min(1).max(100),
    rank: z.number().int().min(0).max(INT4_MAX),
    minLifetimePoints: z.number().int().min(0),
    multiplierBps: z.number().int().min(1).max(100_000),
  })
  .meta({ id: "LoyaltyTier" });

export const LoyaltyReward = z
  .strictObject({
    id: Uuid7,
    name: z.string().trim().min(1).max(200),
    costPoints: points,
    valueMinor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    currency: Currency,
    active: z.boolean(),
    version: z.number().int().min(1),
  })
  .meta({ id: "LoyaltyReward" });

export const LoyaltyRedemption = z
  .strictObject({
    id: Uuid7,
    saleId: Uuid7,
    /** Null for a loyalty tender on a sale with no customer (flag `no_customer`). */
    customerId: Uuid7.nullable(),
    points,
    valueMinor: minor,
    mode: z.enum(["online", "settled_post_hoc"]),
    flags: z.array(RedemptionFlag),
    resolvedAt: Timestamp.nullable(),
  })
  .meta({ id: "LoyaltyRedemption" });

/** Closes a flagged redemption. Moves no points: a manager corrects the balance with an adjustment. */
export const ResolveRedemptionRequest = z
  .strictObject({ note: z.string().max(500).optional() })
  .meta({ id: "LoyaltyResolveRedemptionRequest" });
