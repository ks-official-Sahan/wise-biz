/** Tender arithmetic: remaining balance, cash with change, suggested amounts. Integer minor units only. */

import { convert, money } from "@wise-biz/money";

export type TenderKind = "cash" | "card" | "bank_transfer" | "voucher" | "store_credit" | "loyalty";

export interface TenderEntry {
  readonly id: string;
  readonly kind: TenderKind;
  /** Applied to the sale (change already taken out). */
  readonly amountMinor: number;
  /** Cash handed over, for the drawer count. */
  readonly receivedMinor?: number;
  readonly changeMinor?: number;
  readonly card?: {
    readonly provider: string;
    readonly providerRef?: string;
    readonly authCode?: string;
    readonly last4?: string;
    readonly brand?: string;
  };
  /**
   * Cash in another currency: `amountMinor` here is in that currency, and `fxRate` is sale-currency units for one of
   * it. The tender's own amountMinor + changeMinor is that amount converted.
   */
  readonly foreign?: ForeignCash;
  /** A QR (bank transfer) payment captured by the gateway: the server claims this intent for the sale. */
  readonly gateway?: { readonly intentId: string };
}

export interface ForeignCash {
  readonly currency: string;
  readonly amountMinor: number;
  readonly fxRate: string;
}

export const paid = (tenders: readonly TenderEntry[]): number =>
  tenders.reduce((n, t) => n + t.amountMinor, 0);

export const remaining = (payableMinor: number, tenders: readonly TenderEntry[]): number =>
  Math.max(0, payableMinor - paid(tenders));

/**
 * Cash handed over against what is still owed. Over-paying returns change; under-paying is a partial tender (split
 * payment) and returns none. Never negative, never more than owed.
 */
export function cashTender(
  remainingMinor: number,
  receivedMinor: number,
): {
  readonly amountMinor: number;
  readonly changeMinor: number;
} {
  const received = Math.max(0, Math.trunc(receivedMinor));
  const amountMinor = Math.min(received, remainingMinor);
  return { amountMinor, changeMinor: received - amountMinor };
}

/**
 * Foreign cash handed over against what is still owed: converted at `fxRate` (rounded down, so it is never credited
 * with more than it is worth), then applied like cash with change in the sale currency. Undefined for the sale's own
 * currency, an unknown currency, a bad rate or nothing handed over.
 */
export function foreignCash(
  remainingMinor: number,
  saleCurrency: string,
  f: { readonly currency: string; readonly receivedMinor: number; readonly fxRate: string },
): { amountMinor: number; changeMinor: number; foreign: ForeignCash } | undefined {
  const received = Math.trunc(f.receivedMinor);
  if (f.currency === saleCurrency || received <= 0) return undefined;
  let converted: number;
  try {
    converted = convert(money(received, f.currency), saleCurrency, f.fxRate).minor;
  } catch {
    return undefined;
  }
  return {
    ...cashTender(remainingMinor, converted),
    foreign: { currency: f.currency, amountMinor: received, fxRate: f.fxRate },
  };
}

/** Banknote and coin steps in major units, by currency; others use a decimal ladder. */
const NOTES: Readonly<Record<string, readonly number[]>> = {
  USD: [1, 5, 10, 20, 50, 100],
  EUR: [5, 10, 20, 50, 100, 200],
  GBP: [5, 10, 20, 50],
  LKR: [100, 500, 1000, 2000, 5000],
  INR: [10, 50, 100, 200, 500, 2000],
  JPY: [1000, 5000, 10000],
  KWD: [1, 5, 10, 20],
};
const DEFAULT_NOTES = [1, 5, 10, 20, 50, 100, 500, 1000];

/** Minor units per major unit (100 for USD, 1 for JPY, 1000 for KWD). */
export function minorPerMajor(currency: string): number {
  const digits =
    new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits ?? 2;
  return 10 ** digits;
}

/** The exact amount first, then the next notes that cover it (each rounded up to a note step), at most `max`. */
export function suggestedAmounts(remainingMinor: number, currency: string, max = 4): number[] {
  if (remainingMinor <= 0) return [];
  const unit = minorPerMajor(currency);
  const out = new Set<number>([remainingMinor]);
  const steps = NOTES[currency] ?? DEFAULT_NOTES;
  for (const step of steps) {
    const note = step * unit;
    out.add(Math.ceil(remainingMinor / note) * note);
    if (out.size > max * 2) break;
  }
  return [...out].sort((a, b) => a - b).slice(0, max);
}

/** Change the customer can keep as points (ADR 0037): domestic cash change only, the rule the server checks. */
/** Change the customer kept as points: domestic cash handed over but neither applied nor given back (ADR 0037). */
export const keptChange = (tenders: readonly TenderEntry[]): number =>
  tenders.reduce(
    (n, t) =>
      t.kind === "cash" && t.foreign === undefined && t.receivedMinor !== undefined
        ? n + t.receivedMinor - t.amountMinor - (t.changeMinor ?? 0)
        : n,
    0,
  );

/** Change the customer can still keep as points: the domestic cash change (foreign change is never kept). */
export const keepableChange = (tenders: readonly TenderEntry[]): number =>
  tenders.reduce(
    (n, t) => (t.kind === "cash" && t.foreign === undefined ? n + (t.changeMinor ?? 0) : n),
    0,
  );

/**
 * Quick picks for change to points: the amounts that leave round change (to 0.10, 0.50, 1, 5, 10 … of the currency),
 * smallest first, and all of it last. The cashier can still type any amount up to the change.
 */
export function keepPicks(changeMinor: number, currency: string, max = 4): number[] {
  if (changeMinor <= 0) return [];
  const unit = minorPerMajor(currency);
  const out = new Set<number>();
  for (const step of [unit / 10, unit / 2, unit, unit * 5, unit * 10, unit * 50, unit * 100]) {
    if (!Number.isInteger(step)) continue;
    const k = changeMinor % step;
    if (k > 0) out.add(k);
  }
  out.delete(changeMinor);
  return [...[...out].sort((a, b) => a - b).slice(0, max - 1), changeMinor];
}

/** "19.85" -> 1985 in USD, "500" -> 500 in JPY. Undefined for text that is not an amount in this currency. */
export function parseMajor(text: string, currency: string): number | undefined {
  const digits = Math.round(Math.log10(minorPerMajor(currency)));
  const m = /^(\d{1,9})(?:\.(\d*))?$/.exec(text.trim());
  if (m === null) return undefined;
  const frac = m[2] ?? "";
  if (frac.length > digits) return undefined;
  return Number(m[1]) * minorPerMajor(currency) + Number(frac.padEnd(digits, "0") || "0");
}
