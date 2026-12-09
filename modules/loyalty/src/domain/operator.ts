/** Pure operator-points math (ADR 0029 decision 4). Integers only; voids never subtract. */

const INT4_MAX = 2_147_483_647;

export interface OperatorRules {
  readonly minorPerPoint: number;
  readonly upsellLineThreshold: number;
  readonly upsellBonusPoints: number;
}
export interface LowVoidRules {
  readonly lowVoidBonusPoints: number;
  readonly lowVoidMaxBps: number;
}

/** Points of one sale: floor(net / minorPerPoint) plus the upsell bonus when it has enough lines. Net is clamped at 0. */
export function operatorSalePoints(netMinor: number, lineCount: number, r: OperatorRules): number {
  if (!Number.isSafeInteger(netMinor) || !Number.isSafeInteger(lineCount) || lineCount < 0)
    throw new RangeError("netMinor and lineCount must be integers");
  if (!Number.isSafeInteger(r.minorPerPoint) || r.minorPerPoint < 1)
    throw new RangeError("minorPerPoint must be an integer >= 1");
  // Clamped to int4: an oversized sale must not make the insert throw and stall the partition on redelivery.
  return Math.min(
    INT4_MAX,
    Math.floor(Math.max(0, netMinor) / r.minorPerPoint) +
      (lineCount >= r.upsellLineThreshold ? r.upsellBonusPoints : 0),
  );
}

/**
 * An operator's monthly score: the sum of their sale points, plus the low-void bonus when they made sales and
 * voids/sales <= lowVoidMaxBps (compared by cross-multiplying: no rounding). Voids only count toward the rate.
 */
export function operatorScore(
  salePoints: number,
  sales: number,
  voids: number,
  r: LowVoidRules,
): number {
  const low = sales > 0 && voids * 10_000 <= r.lowVoidMaxBps * sales;
  return salePoints + (low ? r.lowVoidBonusPoints : 0);
}

/** Competition ranking (1, 2, 2, 4) of rows already sorted by points descending. */
export function rankRows<T extends { points: number }>(
  rows: readonly T[],
): (T & { rank: number })[] {
  const out: (T & { rank: number })[] = [];
  for (const [i, r] of rows.entries()) {
    const prev = out[i - 1];
    out.push({ ...r, rank: prev?.points === r.points ? prev.rank : i + 1 });
  }
  return out;
}
