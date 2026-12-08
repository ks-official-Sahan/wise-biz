/** Pure points math. Integer minor units in, integer points out; BigInt inside so a large sale cannot lose precision. */

function posInt(name: string, n: number, min: number): void {
  if (!Number.isSafeInteger(n) || n < min)
    throw new RangeError(`${name} must be an integer >= ${String(min)}`);
}

/** floor(base * tierBps / (10000 * earnMinorPerPoint)). `base` is net-of-tax spend; tier is the one BEFORE this sale. */
export function earnPoints(baseMinor: number, tierBps: number, earnMinorPerPoint: number): number {
  posInt("baseMinor", baseMinor, 0);
  posInt("tierBps", tierBps, 1);
  posInt("earnMinorPerPoint", earnMinorPerPoint, 1);
  return Number((BigInt(baseMinor) * BigInt(tierBps)) / (10_000n * BigInt(earnMinorPerPoint)));
}

/**
 * Cumulative-floor reversal target: floor(pointsEarned * min(cumRefund, base) / base). The caller reverses
 * `target - alreadyReversed`, so partial returns in any order sum to the same total and never exceed what was earned.
 */
export function reversalTarget(
  pointsEarned: number,
  cumRefundMinor: number,
  baseMinor: number,
): number {
  posInt("pointsEarned", pointsEarned, 0);
  posInt("cumRefundMinor", cumRefundMinor, 0);
  posInt("baseMinor", baseMinor, 0);
  if (baseMinor === 0 || pointsEarned === 0) return 0;
  const refunded = BigInt(Math.min(cumRefundMinor, baseMinor));
  return Number((BigInt(pointsEarned) * refunded) / BigInt(baseMinor));
}

/** Points to debit for a loyalty tender with no prior redemption: ceil(amount / pointValue), so the customer never underpays. */
export function postHocPoints(amountMinor: number, pointValueMinor: number): number {
  posInt("amountMinor", amountMinor, 0);
  posInt("pointValueMinor", pointValueMinor, 1);
  return Math.ceil(amountMinor / pointValueMinor);
}
