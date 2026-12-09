export interface OfflineCapInput {
  /** Share of the balance a customer may spend while the POS is offline, in basis points (0..10000). */
  readonly bps: number;
  /** Absolute ceiling in money minor units, or null for none. */
  readonly maxMinor: number | null;
  readonly pointValueMinor: number;
  /** Balance before the redemption; debt (< 0) counts as 0. */
  readonly balance: number;
  /** Points already redeemed offline but not yet synced (POS) or settled since the basis (server). */
  readonly pending: number;
}

/** Points still redeemable offline: min(bps share of the balance, max converted to points) minus pending, never below 0. */
export function offlineCap(i: OfflineCapInput): number {
  const share = Number((BigInt(Math.max(i.balance, 0)) * BigInt(i.bps)) / 10_000n);
  const ceiling = i.maxMinor === null ? Infinity : Math.floor(i.maxMinor / i.pointValueMinor);
  return Math.max(0, Math.min(share, ceiling) - i.pending);
}
