import { z } from "zod";

import { defineEvent } from "../events/index.ts";

/**
 * Loyalty events. One topic keyed `tenantId:customerId`. Payloads hold ids and integers only (no PII, no free text) and
 * always carry `balanceAfter` + `accountVersion`, so a consumer (POS sync, 05c) never needs a callback. Objects are
 * strict: an extra key is a contract break, not a silent pass-through.
 */
export const LOYALTY_TOPIC = "loyalty";

export const REDEMPTION_FLAGS = [
  "over_cap",
  "insufficient_balance",
  "account_closed",
  "tender_mismatch",
  "currency_mismatch",
  /** A loyalty tender on a sale with no customer: nobody was debited. A manager reviews it. */
  "no_customer",
] as const;
export const RedemptionFlag = z.enum(REDEMPTION_FLAGS);
export type RedemptionFlag = z.output<typeof RedemptionFlag>;

const id = z.string().min(1).max(64);
const int = z.number().int();
const account = { balanceAfter: int, accountVersion: int.min(1) };

export const PointsEarnedV1 = defineEvent(
  "loyalty.points.earned",
  1,
  z.strictObject({ customerId: id, saleId: id, points: int.min(1), ...account }),
);
export const PointsRedeemedV1 = defineEvent(
  "loyalty.points.redeemed",
  1,
  z.strictObject({
    customerId: id,
    redemptionId: id,
    saleId: id,
    points: int.min(1),
    valueMinor: int.min(0),
    mode: z.enum(["online", "settled_post_hoc"]),
    flags: z.array(RedemptionFlag),
    ...account,
  }),
);
export const PointsReversedV1 = defineEvent(
  "loyalty.points.reversed",
  1,
  z.strictObject({
    customerId: id,
    kind: z.enum(["earn", "redeem"]),
    sourceType: z.string().min(1).max(32),
    sourceId: id,
    /** Signed ledger delta: negative for an earn reversal, positive for a restored redemption. */
    points: int.refine((n) => n !== 0, "must not be 0"),
    ...account,
  }),
);
export const PointsExpiredV1 = defineEvent(
  "loyalty.points.expired",
  1,
  z.strictObject({ customerId: id, points: int.max(-1), ...account }),
);
export const PointsAdjustedV1 = defineEvent(
  "loyalty.points.adjusted",
  1,
  z.strictObject({
    customerId: id,
    adjustmentId: id,
    points: int.refine((n) => n !== 0, "must not be 0"),
    ...account,
  }),
);
export const TierChangedV1 = defineEvent(
  "loyalty.tier.changed",
  1,
  z.strictObject({
    customerId: id,
    fromTierId: id.nullable(),
    toTierId: id.nullable(),
    lifetimeEarned: int,
    ...account,
  }),
);
export const RedemptionFlaggedV1 = defineEvent(
  "loyalty.redemption.flagged",
  1,
  z.strictObject({
    /** Null for a loyalty tender on a sale with no customer (flag `no_customer`). */
    customerId: id.nullable(),
    redemptionId: id,
    saleId: id,
    points: int.min(1),
    flags: z.array(RedemptionFlag).min(1),
    /** 0 and accountVersion 0 when there is no account to report (no customer). */
    balanceAfter: int,
    accountVersion: int.min(0),
  }),
);
/** A manager closed a flagged redemption in the review queue. Moves no points (adjustments do); the note is audit only. */
export const RedemptionResolvedV1 = defineEvent(
  "loyalty.redemption.resolved",
  1,
  z.strictObject({
    redemptionId: id,
    saleId: id,
    customerId: id.nullable(),
    resolvedBy: id,
    resolvedAt: z.iso.datetime({ offset: true }),
  }),
);

/** Program settings a terminal needs offline (no earn rate or expiry). Keyed `tenantId:settings`. */
export const SettingsUpdatedV1 = defineEvent(
  "loyalty.settings.updated",
  1,
  z.strictObject({
    enabled: z.boolean(),
    currency: z.string().length(3),
    pointValueMinor: int.min(1),
    offlineCapBps: int.min(0).max(10000),
    offlineCapMaxMinor: int.min(0).nullable(),
    pendingTtlMinutes: int.min(1),
    version: int.min(1),
  }),
);

export const LOYALTY_EVENTS = [
  PointsEarnedV1,
  PointsRedeemedV1,
  PointsReversedV1,
  PointsExpiredV1,
  PointsAdjustedV1,
  TierChangedV1,
  RedemptionFlaggedV1,
  RedemptionResolvedV1,
  SettingsUpdatedV1,
] as const;
