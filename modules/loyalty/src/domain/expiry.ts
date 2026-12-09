export interface ExpiryInput {
  /** E: sum of credits whose expires_at is at or before now. */
  readonly expiredCredits: number;
  /** C: sum of non-expire debits, as a positive number. Debits are assumed to spend the oldest points first. */
  readonly debits: number;
  /** X: sum of earlier expire rows, as a positive number. */
  readonly alreadyExpired: number;
  readonly balance: number;
}

/**
 * Points to expire now (>= 0): min(max(0, E - C - X), max(balance, 0)). Watermark form, no lots: spending consumes the
 * oldest credits first, so only credits beyond what was spent can lapse, and expiry never pushes a balance below 0.
 */
export function expiryNeed(i: ExpiryInput): number {
  return Math.min(
    Math.max(0, i.expiredCredits - i.debits - i.alreadyExpired),
    Math.max(i.balance, 0),
  );
}

export interface CarryCredit {
  readonly id: string;
  readonly points: number;
  readonly expiresAt: Date | null;
}
export interface CarryLot {
  readonly originId: string;
  readonly points: number;
  readonly expiresAt: Date | null;
}

/**
 * Open lots of a balance: credits sorted (expires_at asc, nulls last, then id), `consumed` (debits plus expired, a
 * positive number: the watermark's C + X) taken oldest first. Returns the remaining lots; empty lots are dropped.
 */
export function carryLots(credits: readonly CarryCredit[], consumed: number): CarryLot[] {
  const t = (c: CarryCredit) => c.expiresAt?.getTime() ?? Infinity;
  let left = Math.max(0, consumed);
  const lots: CarryLot[] = [];
  for (const c of [...credits].sort(
    (a, b) => t(a) - t(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )) {
    const take = Math.min(left, c.points);
    left -= take;
    if (c.points > take)
      lots.push({ originId: c.id, points: c.points - take, expiresAt: c.expiresAt });
  }
  return lots;
}
