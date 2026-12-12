import { exponentOf, toCurrency } from "./currency.ts";
import { MoneyArgumentError } from "./errors.ts";
import { fromBigint } from "./money.ts";
import { divRound } from "./rounding.ts";

import type { Money } from "./money.ts";
import type { RoundingMode } from "./rounding.ts";

/** A pricing.fx_rates value: numeric(20,10) as a decimal string, never a float. */
const RATE = /^(\d{1,10})(?:\.(\d{1,10}))?$/;

/**
 * Converts `m` into `to` at `rate`, the number of `to` units for one unit of `m`'s currency (the fx_rates row with
 * base = m's currency and quote = `to`). Exact BigInt arithmetic; rounds toward zero by default, so a tender is never
 * credited with more than it is worth.
 */
export function convert(m: Money, to: string, rate: string, mode: RoundingMode = "down"): Money {
  const p = RATE.exec(rate);
  if (p === null) throw new MoneyArgumentError("rate must be a decimal string");
  const frac = p[2] ?? "";
  const num = BigInt(`${p[1] ?? ""}${frac}`);
  if (num === 0n) throw new MoneyArgumentError("rate must be positive");
  const target = toCurrency(to);
  const shift = exponentOf(target) - exponentOf(m.currency) - frac.length;
  const n = BigInt(m.minor) * num * (shift > 0 ? 10n ** BigInt(shift) : 1n);
  const d = shift < 0 ? 10n ** BigInt(-shift) : 1n;
  return fromBigint(divRound(n, d, mode), target);
}
