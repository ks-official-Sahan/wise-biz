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

export interface EarnRule {
  readonly kind: "category" | "promotion";
  readonly targetId: string;
  readonly multiplierBps: number;
  /** Epoch ms, inclusive. null = no start. */
  readonly startsAt: number | null;
  /** Epoch ms, exclusive. null = no end. */
  readonly endsAt: number | null;
}

/** A line's rate in bps: the highest matching rule active at `atMs`, floored at 10000 (base). Rules never stack. */
export function lineEarnBps(
  categoryIds: readonly string[],
  rules: readonly EarnRule[],
  promotionIds: readonly string[],
  atMs: number,
): number {
  const cats = new Set(categoryIds);
  const promos = new Set(promotionIds);
  let best = 10_000;
  for (const r of rules) {
    if (r.multiplierBps <= best) continue;
    if (r.startsAt !== null && atMs < r.startsAt) continue;
    if (r.endsAt !== null && atMs >= r.endsAt) continue;
    if ((r.kind === "category" ? cats : promos).has(r.targetId)) best = r.multiplierBps;
  }
  return best;
}

export interface EarnLine {
  readonly netMinor: number;
  readonly bps: number;
}

/**
 * floor(max(0, sum(net * lineBps)) * tierBps / (10^8 * earnMinorPerPoint)); equals earnPoints(max(0, sum net)) when every
 * bps is 10000. A line may be negative (a discount line): it reduces the sum at its own rate.
 */
export function earnPointsForLines(
  lines: readonly EarnLine[],
  tierBps: number,
  earnMinorPerPoint: number,
): number {
  posInt("tierBps", tierBps, 1);
  posInt("earnMinorPerPoint", earnMinorPerPoint, 1);
  let sum = 0n;
  for (const l of lines) {
    posInt("netMinor", l.netMinor, Number.MIN_SAFE_INTEGER);
    posInt("bps", l.bps, 1);
    sum += BigInt(l.netMinor) * BigInt(l.bps);
  }
  if (sum <= 0n) return 0;
  return Number((sum * BigInt(tierBps)) / (100_000_000n * BigInt(earnMinorPerPoint)));
}

/** Net-weighted average line rate (audit value on sale_postings); 10000 when there is no spend. */
export function effectiveBps(lines: readonly EarnLine[]): number {
  let net = 0n;
  let weighted = 0n;
  for (const l of lines) {
    net += BigInt(l.netMinor);
    weighted += BigInt(l.netMinor) * BigInt(l.bps);
  }
  if (net <= 0n || weighted <= 0n) return 10_000;
  // mixed-sign lines can push the average outside the rule range; clamp to it (CHECK on sale_postings.earn_bps)
  return Math.min(100_000, Math.max(10_000, Number(weighted / net)));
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
