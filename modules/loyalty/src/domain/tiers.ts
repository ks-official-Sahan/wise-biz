export interface Tier {
  readonly id: string;
  readonly rank: number;
  readonly minLifetimePoints: number;
  readonly multiplierBps: number;
}

/** Highest-rank tier whose threshold the lifetime total has reached, or null when none (or no tiers). */
export function tierFor<T extends Tier>(lifetimeEarned: number, tiers: readonly T[]): T | null {
  let best: T | null = null;
  for (const t of tiers) {
    if (t.minLifetimePoints <= lifetimeEarned && (best === null || t.rank > best.rank)) best = t;
  }
  return best;
}
