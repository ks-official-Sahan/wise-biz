import type { Queryable } from "@wise-biz/sync";

/** A synced `pricing.fx_rates` row: 1 `base` is `rate` `quote`. */
export interface FxRatePayload {
  readonly fxRateId: string;
  readonly base: string;
  readonly quote: string;
  readonly rate: string;
  readonly validFrom: string;
}

export interface FxOption {
  /** The foreign currency the cashier can take. */
  readonly currency: string;
  /** Sale-currency units for one of it. */
  readonly rate: string;
}

// shortcut: fixed 7-day window, make it a tenant setting when a tenant asks
const MAX_AGE_MS = 7 * 86_400_000;

/** Per foreign currency, the latest rate into `saleCurrency` in force at `nowMs`; none older than a week. */
export function pickFxRates(
  rows: readonly FxRatePayload[],
  saleCurrency: string,
  nowMs: number,
): FxOption[] {
  const best = new Map<string, { at: number; rate: string }>();
  for (const r of rows) {
    const at = Date.parse(r.validFrom);
    if (r.quote !== saleCurrency || r.base === saleCurrency || !(at <= nowMs)) continue;
    if (nowMs - at > MAX_AGE_MS) continue;
    const seen = best.get(r.base);
    if (seen === undefined || at > seen.at) best.set(r.base, { at, rate: r.rate });
  }
  return [...best]
    .map(([currency, b]) => ({ currency, rate: b.rate }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

/** The foreign cash this terminal can take now, from the rates the change feed stored. */
export async function loadFxRates(
  db: Queryable,
  saleCurrency: string,
  nowMs: number,
): Promise<FxOption[]> {
  const rows = await db.all<{ payload: string }>(
    "SELECT payload FROM entities WHERE dataset = 'prices' AND entity = 'fx_rate'",
  );
  return pickFxRates(
    rows.map((r) => JSON.parse(r.payload) as FxRatePayload),
    saleCurrency,
    nowMs,
  );
}
