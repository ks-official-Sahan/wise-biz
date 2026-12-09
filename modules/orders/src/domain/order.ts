import { divRound } from "@wise-biz/money";

/** Pure order rules: no IO, no clock. Money is integer minor units; products of amount and bps go through bigint. */

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "picking",
  "packed",
  "ready",
  "completed",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

const FLOW: readonly OrderStatus[] = [
  "pending",
  "confirmed",
  "picking",
  "packed",
  "ready",
  "completed",
];

/** The next step on the happy path, or a cancel from any status that is not final. */
export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  if (from === "completed" || from === "cancelled") return false;
  if (to === "cancelled") return true;
  return FLOW.indexOf(to) === FLOW.indexOf(from) + 1;
}

/** What `advance` may target: confirm, complete and cancel have their own commands (stock and money happen there). */
export const ADVANCE_TARGETS = ["picking", "packed", "ready"] as const;

const bps = (amount: number, rate: number): bigint => BigInt(amount) * BigInt(rate);
const BPS_DEN = 10_000;

/** Smallest first deposit: the bps share of the total, rounded up. */
export function layawayMinDeposit(totalMinor: number, minDepositBps: number): number {
  return Number(divRound(bps(totalMinor, minDepositBps), BPS_DEN, "up"));
}

/** Cancellation fee: bps share of the total, half up, never more than what was paid. */
export function layawayCancelFee(totalMinor: number, feeBps: number, paidMinor: number): number {
  return Math.min(Number(divRound(bps(totalMinor, feeBps), BPS_DEN, "half-up")), paidMinor);
}

/** Amount handed back when an order is cancelled: everything paid, less the fee on a layaway. */
export function refundOnCancel(o: {
  kind: "standard" | "layaway";
  totalMinor: number;
  paidMinor: number;
  feeBps: number;
}): number {
  if (o.kind === "standard") return o.paidMinor;
  return o.paidMinor - layawayCancelFee(o.totalMinor, o.feeBps, o.paidMinor);
}

/** `YYYY-MM-DD` plus whole days (UTC, so no DST shift). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface ScheduleRow {
  seq: number;
  dueOn: string;
  amountMinor: number;
}

/**
 * Even instalments of what is left after the deposit. Due dates are spread evenly over `maxDays`, the last one on the
 * final day. The remainder goes on the last instalment, so the rows sum exactly to the balance. Never more instalments
 * than minor units (each is at least 1).
 */
export function layawaySchedule(p: {
  totalMinor: number;
  depositMinor: number;
  instalments: number;
  maxDays: number;
  startOn: string;
}): ScheduleRow[] {
  const balance = p.totalMinor - p.depositMinor;
  if (balance <= 0) return [];
  const n = Math.min(p.instalments, balance);
  const each = Number(BigInt(balance) / BigInt(n));
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    dueOn: addDays(p.startOn, Number((BigInt(p.maxDays) * BigInt(i + 1)) / BigInt(n))),
    amountMinor: i === n - 1 ? balance - each * (n - 1) : each,
  }));
}
