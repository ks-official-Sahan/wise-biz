import { AdvanceOrderCommandSchema, CompleteOrderCommandSchema } from "@wise-biz/contracts";
import { TransportError } from "@wise-biz/sync";

import type { QuoteForSale } from "../../sell/model/sell-model.ts";
import type { AdvanceOrderCommand, CompleteOrderCommand } from "@wise-biz/contracts";
import type { OutboxTx, StoredCommand } from "@wise-biz/sync";

export type Fulfilment = "pickup" | "delivery";
export type AdvanceTarget = AdvanceOrderCommand["to"];
export type CompleteOutcome = CompleteOrderCommand["outcome"];

/** One row of `GET /v1/orders/terminal/queue`, validated. Contact data is not part of it. */
export interface QueueOrder {
  readonly id: string;
  readonly no: string;
  readonly status: string;
  readonly fulfilment: Fulfilment;
  readonly totalMinor: number;
  readonly paidMinor: number;
  readonly currency: string;
  readonly customerName?: string;
  readonly lines: readonly { readonly name: string; readonly qty: string }[];
}

export type QueueReason = "offline" | "forbidden" | "limited" | "error";
export type QueueResult =
  | { readonly ok: true; readonly orders: readonly QueueOrder[] }
  | { readonly ok: false; readonly reason: QueueReason };

export type QuoteReason = "offline" | "not_found" | "forbidden" | "limited" | "error";
export type QuoteResult =
  | { readonly ok: true; readonly quote: QuoteForSale }
  | { readonly ok: false; readonly reason: QuoteReason };

/** Signed GET through the controller. Throws `TransportError` on a failure, like the customer lookup. */
export type GetPort = (path: string) => Promise<{ body: unknown }>;

export type NextAction =
  | { readonly kind: "advance"; readonly to: AdvanceTarget }
  | { readonly kind: "complete"; readonly outcome: CompleteOutcome }
  | { readonly kind: "wait"; readonly reason: "unpaid" }
  | { readonly kind: "none" };

/** Order steps in the till's order: confirmed -> picking -> packed -> ready, then the customer collects or it is delivered. */
const NEXT_STEP = new Map<string, AdvanceTarget>([
  ["confirmed", "picking"],
  ["picking", "packed"],
  ["packed", "ready"],
]);

/** The one step this till offers for an order. Completion needs the order paid in full (never a float, never a guess). */
export function nextAction(
  o: Pick<QueueOrder, "status" | "fulfilment" | "totalMinor" | "paidMinor">,
): NextAction {
  const to = NEXT_STEP.get(o.status);
  if (to !== undefined) return { kind: "advance", to };
  if (o.status !== "ready") return { kind: "none" };
  if (o.paidMinor < o.totalMinor) return { kind: "wait", reason: "unpaid" };
  return { kind: "complete", outcome: o.fulfilment === "delivery" ? "delivered" : "picked_up" };
}

const isMinor = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const isText = (v: unknown): v is string => typeof v === "string";
const isQty = (v: unknown): v is string | number =>
  isText(v) || (typeof v === "number" && Number.isFinite(v));

function toOrder(x: unknown): QueueOrder | undefined {
  const o = x as (Partial<Record<keyof QueueOrder, unknown>> & { orderRef?: unknown }) | null;
  if (o === null || typeof o !== "object") return undefined;
  // The server sends `orderRef` (O-000123); `no` is accepted for older servers and tests.
  const no = isText(o.orderRef) ? o.orderRef : o.no;
  const lines = Array.isArray(o.lines) ? o.lines : undefined;
  if (
    !isText(o.id) ||
    !(isText(no) || typeof no === "number") ||
    !isText(o.status) ||
    (o.fulfilment !== "pickup" && o.fulfilment !== "delivery") ||
    !isMinor(o.totalMinor) ||
    !isMinor(o.paidMinor) ||
    !isText(o.currency) ||
    lines?.every(
      (l) => isText((l as { name?: unknown }).name) && isQty((l as { qty?: unknown }).qty),
    ) !== true
  )
    return undefined;
  return {
    id: o.id,
    no: String(no),
    status: o.status,
    fulfilment: o.fulfilment,
    totalMinor: o.totalMinor,
    paidMinor: o.paidMinor,
    currency: o.currency,
    ...(isText(o.customerName) ? { customerName: o.customerName } : {}),
    lines: lines.map((l) => {
      const v = l as { name: string; qty: string | number };
      return { name: v.name, qty: String(v.qty) };
    }),
  };
}

/** Rows that do not match the contract are dropped one by one, so one bad row never hides the queue. */
export function parseQueue(body: unknown): readonly QueueOrder[] | undefined {
  const items = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return undefined;
  return items.flatMap((x) => {
    const o = toOrder(x);
    return o === undefined ? [] : [o];
  });
}

/** A read the till waits on gives up after this; a hung link reads as offline, never a stuck sheet. */
export const READ_TIMEOUT_MS = 10_000;

const timed = (port: GetPort, path: string): Promise<{ body: unknown }> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new TransportError("timed out", { status: 0 }));
    }, READ_TIMEOUT_MS);
  });
  return Promise.race([port(path), timeout]).finally(() => {
    clearTimeout(timer);
  });
};

const reasonOf = (e: unknown): QueueReason & QuoteReason => {
  if (e instanceof TransportError) {
    if (e.status === 0) return "offline";
    if (e.status === 403) return "forbidden";
    if (e.status === 429) return "limited";
  }
  return "error";
};

/** The open orders of this branch. Online only; every failure is a reason, never a throw. */
export async function loadQueue(port: GetPort | undefined): Promise<QueueResult> {
  if (port === undefined) return { ok: false, reason: "offline" };
  try {
    const { body } = await timed(port, "/v1/orders/terminal/queue");
    const orders = parseQueue(body);
    return orders === undefined ? { ok: false, reason: "error" } : { ok: true, orders };
  } catch (e) {
    return { ok: false, reason: reasonOf(e) };
  }
}

const QUOTE_NO = /^[A-Za-z0-9-]{1,32}$/;

function toQuote(body: unknown): QuoteForSale | undefined {
  const q = body as { id?: unknown; currency?: unknown; lines?: unknown } | null;
  if (q === null || typeof q !== "object" || !isText(q.id) || !isText(q.currency)) return undefined;
  if (!Array.isArray(q.lines) || q.lines.length === 0) return undefined;
  const lines = q.lines.map((l) => l as Record<string, unknown>);
  if (
    !lines.every(
      (l) => isText(l.variantId) && isQty(l.qty) && isMinor(l.unitPriceMinor) && isText(l.name),
    )
  )
    return undefined;
  return {
    id: q.id,
    currency: q.currency,
    lines: lines.map((l) => ({
      variantId: l.variantId as string,
      qty: l.qty as string | number,
      unitPriceMinor: l.unitPriceMinor as number,
      name: l.name as string,
    })),
  };
}

/** A quote by its number. The number is checked before it reaches the URL; a 404 is "not_found". */
export async function lookupQuote(port: GetPort | undefined, no: string): Promise<QuoteResult> {
  const n = no.trim();
  if (!QUOTE_NO.test(n)) return { ok: false, reason: "not_found" };
  if (port === undefined) return { ok: false, reason: "offline" };
  try {
    const { body } = await timed(port, `/v1/orders/terminal/quotes/by-no/${encodeURIComponent(n)}`);
    const quote = toQuote(body);
    return quote === undefined ? { ok: false, reason: "error" } : { ok: true, quote };
  } catch (e) {
    if (e instanceof TransportError && e.status === 404) return { ok: false, reason: "not_found" };
    return { ok: false, reason: reasonOf(e) };
  }
}

export interface OrderCommandDeps {
  readonly transaction: <T>(fn: (tx: OutboxTx) => Promise<T>) => Promise<T>;
}

/** Queues `advance_order` in one local transaction. No network: it syncs when the terminal is online. */
export async function advanceOrder(
  deps: OrderCommandDeps,
  input: { orderId: string; operatorId: string; to: AdvanceTarget },
): Promise<void> {
  const body = AdvanceOrderCommandSchema.omit({ meta: true }).parse(input);
  await deps.transaction((tx) => tx.enqueue("advance_order", body));
}

/** Queues `complete_order` in one local transaction. The caller has checked `nextAction` (paid, ready). */
export async function completeOrder(
  deps: OrderCommandDeps,
  input: { orderId: string; operatorId: string; outcome: CompleteOutcome },
): Promise<void> {
  const body = CompleteOrderCommandSchema.omit({ meta: true }).parse(input);
  await deps.transaction((tx) => tx.enqueue("complete_order", body));
}

/** The queue as it reads after a step was queued: advanced rows move on, completed rows leave the queue. */
export function afterStep(
  orders: readonly QueueOrder[],
  orderId: string,
  action: NextAction,
): readonly QueueOrder[] {
  if (action.kind === "advance")
    return orders.map((o) => (o.id === orderId ? { ...o, status: action.to } : o));
  if (action.kind === "complete") return orders.filter((o) => o.id !== orderId);
  return orders;
}

/**
 * The server queue with this terminal's unsynced steps replayed in outbox order. A reopened sheet then reads as the
 * till left it and never offers a step that is already queued (the server would refuse the stale transition).
 */
export function withPending(
  orders: readonly QueueOrder[],
  pending: readonly Pick<StoredCommand, "command">[],
): readonly QueueOrder[] {
  return pending.reduce<readonly QueueOrder[]>((rows, { command: { type, body } }) => {
    const id = body.orderId;
    if (typeof id !== "string") return rows;
    if (type === "advance_order" && typeof body.to === "string")
      return afterStep(rows, id, { kind: "advance", to: body.to as AdvanceTarget });
    if (type === "complete_order")
      return afterStep(rows, id, { kind: "complete", outcome: "picked_up" });
    return rows;
  }, orders);
}

/** The controller's orders methods, as the sheets use them. */
export interface OrdersPort {
  readonly queue: () => Promise<QueueResult>;
  readonly quote: (no: string) => Promise<QuoteResult>;
  readonly advance: (input: Parameters<typeof advanceOrder>[1]) => Promise<void>;
  readonly complete: (input: Parameters<typeof completeOrder>[1]) => Promise<void>;
}

export const STATUS_LABEL: Readonly<Record<string, string>> = {
  confirmed: "Confirmed",
  picking: "Picking",
  packed: "Packed",
  ready: "Ready",
};
