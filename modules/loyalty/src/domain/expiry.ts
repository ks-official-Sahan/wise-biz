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
