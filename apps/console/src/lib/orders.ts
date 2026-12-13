"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { ApiError, api, isRefusal } from "./api.ts";
import { mayShow } from "./permissions.ts";
import { formatPrice, parsePrice } from "./pricing.ts";
import { checkQty } from "./procurement.ts";
import { STALE } from "./queries.ts";

import type { Built } from "./procurement.ts";

// ---- shapes (mirror modules/orders/src/schemas.ts) ----

export type OrderStatus =
  "pending" | "confirmed" | "picking" | "packed" | "ready" | "completed" | "cancelled";
export type QuoteStatus = "draft" | "sent" | "accepted" | "expired" | "cancelled" | "converted";
export type Channel = "counter" | "phone" | "storefront";
export type Fulfilment = "pickup" | "delivery";
export type OrderKind = "standard" | "layaway";
export type PayMethod = "cash" | "card" | "transfer" | "other";
export type PayKind = "deposit" | "installment" | "balance";
export type AdvanceTarget = "picking" | "packed" | "ready";

export interface OrderLine {
  readonly line: number;
  readonly variantId: string;
  readonly qty: string;
  readonly unitPriceMinor: number;
  readonly discountMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
}

export interface Payment {
  readonly id: string;
  readonly kind: PayKind | "refund";
  readonly amountMinor: number;
  readonly method: PayMethod;
  readonly reference: string;
  readonly recordedAt: string;
}

export interface Instalment {
  readonly seq: number;
  readonly dueOn: string;
  readonly amountMinor: number;
}

export interface Order {
  readonly id: string;
  readonly orderNo: number;
  readonly orderRef: string;
  readonly channel: Channel;
  readonly kind: OrderKind;
  readonly fulfilment: Fulfilment;
  readonly status: OrderStatus;
  readonly outcome: "picked_up" | "delivered" | null;
  readonly branchId: string;
  readonly locationId: string;
  readonly customerId: string | null;
  readonly deliveryAddressId: string | null;
  readonly quoteId: string | null;
  readonly priceListId: string;
  readonly currency: string;
  readonly discountMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
  readonly paidMinor: number;
  /** What cancelling now would refund (0 when closed, unpaid, or the layaway fee keeps it all). */
  readonly cancelRefundMinor: number;
  readonly holdExpiresAt: string | null;
  readonly notes: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines: readonly OrderLine[];
  readonly payments: readonly Payment[];
  readonly schedule: readonly Instalment[];
}

export interface Quote {
  readonly id: string;
  readonly quoteNo: number;
  readonly quoteRef: string;
  readonly status: QuoteStatus;
  readonly branchId: string;
  readonly locationId: string;
  readonly customerId: string | null;
  readonly priceListId: string;
  readonly currency: string;
  readonly validUntil: string;
  readonly notes: string;
  readonly discountMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
  readonly convertedOrderId: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines: readonly OrderLine[];
}

// ---- keys and fetchers ----

export const ordersKeys = {
  all: (t: string) => [t, "orders"] as const,
  list: (t: string, status: OrderStatus | "") => [t, "orders", "list", status] as const,
  order: (t: string, id: string) => [t, "orders", "order", id] as const,
  quotes: (t: string, status: QuoteStatus | "") => [t, "orders", "quotes", status] as const,
  quote: (t: string, id: string) => [t, "orders", "quote", id] as const,
  /** Under the document's key, so invalidating the order or quote refreshes its history too. */
  messages: (t: string, doc: "order" | "quote", id: string) =>
    [t, "orders", doc, id, "messages"] as const,
  /** Under the order's key, so invalidating the order refreshes its links too. */
  payLinks: (t: string, id: string) => [t, "orders", "order", id, "payLinks"] as const,
};

const PAGE_SIZE = "50";

/** Keyset page query: the API pages by `after` (the last id) and answers `nextCursor`. */
function pageQuery(params: Record<string, string>, after: string | null): string {
  const q = new URLSearchParams({ limit: PAGE_SIZE, ...params });
  if (after !== null) q.set("after", after);
  return q.toString();
}
export const orderQuery = (status: OrderStatus | "", after: string | null): string =>
  pageQuery(status === "" ? {} : { status }, after);
export const quoteQuery = (status: QuoteStatus | "", after: string | null): string =>
  pageQuery(status === "" ? {} : { status }, after);

export const useOrders = (t: string, status: OrderStatus | "") =>
  useInfiniteQuery({
    queryKey: ordersKeys.list(t, status),
    queryFn: ({ signal, pageParam }) =>
      api<{ items: Order[]; nextCursor: string | null }>(
        "GET",
        `/v1/orders/orders?${orderQuery(status, pageParam)}`,
        { signal },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: STALE.list,
  });

export const useOrder = (t: string, id: string) =>
  useQuery({
    queryKey: ordersKeys.order(t, id),
    queryFn: ({ signal }) =>
      api<Order>("GET", `/v1/orders/orders/${encodeURIComponent(id)}`, { signal }),
    staleTime: STALE.live,
  });

export const useQuotes = (t: string, status: QuoteStatus | "") =>
  useInfiniteQuery({
    queryKey: ordersKeys.quotes(t, status),
    queryFn: ({ signal, pageParam }) =>
      api<{ items: Quote[]; nextCursor: string | null }>(
        "GET",
        `/v1/orders/quotes?${quoteQuery(status, pageParam)}`,
        { signal },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: STALE.list,
  });

export const useQuote = (t: string, id: string) =>
  useQuery({
    queryKey: ordersKeys.quote(t, id),
    queryFn: ({ signal }) =>
      api<Quote>("GET", `/v1/orders/quotes/${encodeURIComponent(id)}`, { signal }),
    staleTime: STALE.live,
  });

export type MessageKind =
  "quote_sent" | "order_confirmed" | "order_ready" | "order_completed" | "order_cancelled";
export type MessageStatus = "pending" | "sending" | "sent" | "failed" | "skipped";
export interface CustomerMessage {
  readonly id: string;
  readonly kind: MessageKind;
  readonly subject: string;
  readonly body: string;
  readonly status: MessageStatus;
  readonly createdAt: string;
  readonly sentAt: string | null;
}

/** Customer emails queued for one order or quote, oldest first. Needs orders:read, like the document. */
export const useMessages = (t: string, doc: "order" | "quote", id: string) =>
  useQuery({
    queryKey: ordersKeys.messages(t, doc, id),
    queryFn: ({ signal }) =>
      api<{ items: CustomerMessage[] }>(
        "GET",
        `/v1/orders/${doc === "order" ? "orders" : "quotes"}/${encodeURIComponent(id)}/messages`,
        { signal },
      ),
    staleTime: STALE.live,
  });

export type PayLinkStatus = "active" | "expired" | "revoked";

/** A pay link as staff see it. The code is never sent back: it is shown once, when the link is made. */
export interface PayLinkView {
  readonly id: string;
  readonly orderId: string;
  readonly amountMinor: number | null;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
  readonly status: PayLinkStatus;
}

/** An order's pay links, newest first. Needs payments:read; the page hides the section without it. */
export const usePayLinks = (t: string, orderId: string, enabled: boolean) =>
  useQuery({
    queryKey: ordersKeys.payLinks(t, orderId),
    queryFn: ({ signal }) =>
      api<{ items: PayLinkView[] }>(
        "GET",
        `/v1/payments/links?${new URLSearchParams({ orderId }).toString()}`,
        { signal },
      ),
    enabled,
    staleTime: STALE.live,
  });

/** Same-origin URL of a quote's PDF. Opened in a new tab; the API answers inline with the session cookie. */
export const quotePdfUrl = (id: string): string =>
  `/v1/orders/quotes/${encodeURIComponent(id)}/pdf`;

// ---- status words ----

export const ORDER_STATUS_LABEL: Readonly<Record<OrderStatus, string>> = {
  pending: "Pending",
  confirmed: "Confirmed",
  picking: "Picking",
  packed: "Packed",
  ready: "Ready",
  completed: "Completed",
  cancelled: "Cancelled",
};

export const QUOTE_STATUS_LABEL: Readonly<Record<QuoteStatus, string>> = {
  draft: "Draft",
  sent: "Sent",
  accepted: "Accepted",
  expired: "Expired",
  cancelled: "Cancelled",
  converted: "Converted to order",
};

export const CHANNEL_LABEL: Readonly<Record<Channel, string>> = {
  counter: "Counter",
  phone: "Phone",
  storefront: "Storefront",
};

export const KIND_LABEL: Readonly<Record<OrderKind, string>> = {
  standard: "Standard",
  layaway: "Layaway",
};

export const PAY_KIND_LABEL: Readonly<Record<PayKind | "refund", string>> = {
  deposit: "Deposit",
  installment: "Instalment",
  balance: "Balance",
  refund: "Refund",
};

export const METHOD_LABEL: Readonly<Record<PayMethod, string>> = {
  cash: "Cash",
  card: "Card",
  transfer: "Bank transfer",
  other: "Other",
};

/** Happy-path order of statuses. Cancel is allowed from any status that is not final. */
export const ORDER_FLOW: readonly OrderStatus[] = [
  "pending",
  "confirmed",
  "picking",
  "packed",
  "ready",
  "completed",
];

/** Timeline for the detail page: done, current or to do, always said in words (never colour alone). */
export function orderTimeline(
  status: OrderStatus,
): readonly { readonly status: OrderStatus; readonly state: "done" | "current" | "todo" }[] {
  if (status === "cancelled") return [{ status, state: "current" }];
  const at = ORDER_FLOW.indexOf(status);
  return ORDER_FLOW.map((s, i) => ({
    status: s,
    state: i < at ? "done" : i === at ? "current" : "todo",
  }));
}

// ---- actions by status ----

export interface OrderActions {
  readonly confirm: boolean;
  readonly advance: AdvanceTarget | null;
  readonly complete: boolean;
  readonly cancel: boolean;
  readonly pay: boolean;
  /** Send the customer a link to pay what is still owed online. */
  readonly payLink: boolean;
}

const NEXT_STEP: Partial<Record<OrderStatus, AdvanceTarget>> = {
  confirmed: "picking",
  picking: "packed",
  packed: "ready",
};

/** Which actions an order offers in its current state. The API decides too; this only hides what cannot work. */
export function orderActions(o: Pick<Order, "status" | "paidMinor" | "totalMinor">): OrderActions {
  const open = o.status !== "completed" && o.status !== "cancelled";
  return {
    confirm: o.status === "pending",
    advance: NEXT_STEP[o.status] ?? null,
    complete: o.status === "ready",
    cancel: open,
    pay: open && o.paidMinor < o.totalMinor,
    payLink: open && o.paidMinor < o.totalMinor,
  };
}

/**
 * Actions the caller may see. Unknown permissions (undefined) show the control: the server answers 404 to a caller
 * without the grant. A cancel that would refund money also needs orders:refund (the API refunds it).
 */
export function orderActionsFor(
  o: Pick<Order, "status" | "paidMinor" | "totalMinor" | "cancelRefundMinor">,
  held: ReadonlySet<string> | undefined,
): OrderActions {
  const a = orderActions(o);
  const write = mayShow(held, "orders:write");
  return {
    confirm: a.confirm && write,
    advance: mayShow(held, "orders:fulfil") ? a.advance : null,
    complete: a.complete && mayShow(held, "orders:fulfil"),
    cancel: a.cancel && write && (o.cancelRefundMinor === 0 || mayShow(held, "orders:refund")),
    pay: a.pay && write,
    payLink: a.payLink && mayShow(held, "payments:write"),
  };
}

export function quoteActions(q: Pick<Quote, "status">) {
  return {
    send: q.status === "draft",
    accept: q.status === "sent",
    cancel: q.status === "draft" || q.status === "sent" || q.status === "accepted",
    convert: q.status === "sent" || q.status === "accepted",
  };
}

/** Quote actions the caller may see. All of them write. */
export function quoteActionsFor(q: Pick<Quote, "status">, held: ReadonlySet<string> | undefined) {
  const a = quoteActions(q);
  const write = mayShow(held, "orders:write");
  return {
    send: a.send && write,
    accept: a.accept && write,
    cancel: a.cancel && write,
    convert: a.convert && write,
  };
}

/** Pickup completes as picked up, delivery as delivered. */
export const completeOutcome = (f: Fulfilment): "picked_up" | "delivered" =>
  f === "pickup" ? "picked_up" : "delivered";

export const owedMinor = (o: Pick<Order, "totalMinor" | "paidMinor">): number =>
  Math.max(0, o.totalMinor - o.paidMinor);

// ---- forms ----

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DIGITS_RE = /^\d{1,2}$/;
const REF_MAX = 80;
const NOTES_MAX = 2000;

export interface DraftLine {
  readonly key: string;
  readonly variantId: string;
  readonly qty: string;
}

export interface LineBody {
  readonly variantId: string;
  readonly qty: string;
}

/** Lines keyed `<line key>.variantId` / `<line key>.qty`, so each message sits beside its input. */
function buildLines(lines: readonly DraftLine[], errors: Map<string, string>): LineBody[] {
  if (lines.length === 0) errors.set("lines", "Add at least one product.");
  const seen = new Set<string>();
  const out: LineBody[] = [];
  for (const l of lines) {
    if (seen.has(l.variantId))
      errors.set(`${l.key}.variantId`, "This product is already on a line.");
    seen.add(l.variantId);
    const qty = checkQty(l.qty);
    if (qty.ok) out.push({ variantId: l.variantId, qty: qty.qty });
    else errors.set(`${l.key}.qty`, qty.message);
  }
  return out;
}

/** Optional customer id as typed: blank is a walk-in (null); anything else must be an id. */
function optionalId(raw: string, errors: Map<string, string>, key: string, message: string) {
  const v = raw.trim().toLowerCase();
  if (v === "") return null;
  if (!UUID_RE.test(v)) {
    errors.set(key, message);
    return null;
  }
  return v;
}

/** Amount as typed, in the currency's minor units. Above zero and within the limit when one is given. */
export function buildAmount(
  input: string,
  currency: string,
  maxMinor?: number,
):
  { readonly ok: true; readonly minor: number } | { readonly ok: false; readonly message: string } {
  if (input.trim() === "") return { ok: false, message: "Enter the amount received." };
  const minor = parsePrice(input, currency);
  if (typeof minor === "string") return { ok: false, message: minor };
  if (minor <= 0) return { ok: false, message: "Enter an amount above zero." };
  if (maxMinor !== undefined && minor > maxMinor)
    return {
      ok: false,
      message: `The most still owed is ${formatPrice(maxMinor, currency)}.`,
    };
  return { ok: true, minor };
}

/**
 * A pay link body. The full balance leaves the amount out, so the link follows the balance; a smaller amount is a
 * part payment. The API refuses an amount above the balance too.
 */
export function buildPayLink(
  orderId: string,
  input: string,
  currency: string,
  owedMinor: number,
):
  | {
      readonly ok: true;
      readonly body: { readonly orderId: string; readonly amountMinor?: number };
    }
  | { readonly ok: false; readonly message: string } {
  const amount = buildAmount(input, currency, owedMinor);
  if (!amount.ok) return amount;
  return {
    ok: true,
    body: amount.minor < owedMinor ? { orderId, amountMinor: amount.minor } : { orderId },
  };
}

export interface PaymentForm {
  readonly kind: PayKind;
  readonly amount: string;
  readonly method: PayMethod;
  readonly reference: string;
}

export interface PaymentBody {
  readonly kind: PayKind;
  readonly amountMinor: number;
  readonly method: PayMethod;
  readonly reference: string;
}

/** A payment against an order: never above what is still owed. The API refuses an overpayment too. */
export function buildPayment(f: PaymentForm, currency: string, owed: number): Built<PaymentBody> {
  const errors = new Map<string, string>();
  const amount = buildAmount(f.amount, currency, owed);
  if (!amount.ok) errors.set("amount", amount.message);
  const reference = f.reference.trim();
  if (reference.length > REF_MAX)
    errors.set("reference", `Keep the reference to ${String(REF_MAX)} characters.`);
  if (errors.size > 0 || !amount.ok) return { ok: false, errors };
  return {
    ok: true,
    body: { kind: f.kind, amountMinor: amount.minor, method: f.method, reference },
  };
}

export interface QuoteForm {
  readonly branchId: string;
  readonly locationId: string;
  readonly customerId: string;
  readonly priceListId: string;
  readonly validUntil: string;
  readonly notes: string;
  readonly lines: readonly DraftLine[];
}

export interface QuoteBody {
  readonly branchId: string;
  readonly locationId: string;
  readonly customerId: string | null;
  readonly priceListId: string;
  readonly validUntil?: string;
  readonly notes: string;
  readonly lines: readonly LineBody[];
}

/** Quote request: lines are variant and quantity only, prices are frozen by the server at creation. */
export function buildQuote(f: QuoteForm): Built<QuoteBody> {
  const errors = new Map<string, string>();
  if (f.branchId === "") errors.set("branchId", "Pick a branch.");
  if (f.locationId === "") errors.set("locationId", "Pick a location.");
  if (f.priceListId === "") errors.set("priceListId", "Pick a price list.");
  const validUntil = f.validUntil.trim();
  if (validUntil !== "" && !DATE_RE.test(validUntil)) errors.set("validUntil", "Pick a date.");
  const customerId = optionalId(
    f.customerId,
    errors,
    "customerId",
    "Enter the customer's id, or leave it blank.",
  );
  const lines = buildLines(f.lines, errors);
  const notes = f.notes.trim();
  if (notes.length > NOTES_MAX)
    errors.set("notes", `Keep the notes to ${String(NOTES_MAX)} characters.`);
  if (errors.size > 0) return { ok: false, errors };
  return {
    ok: true,
    body: {
      branchId: f.branchId,
      locationId: f.locationId,
      customerId,
      priceListId: f.priceListId,
      ...(validUntil === "" ? {} : { validUntil }),
      notes,
      lines,
    },
  };
}

export interface OrderForm {
  readonly channel: Channel;
  readonly kind: OrderKind;
  readonly fulfilment: Fulfilment;
  readonly branchId: string;
  readonly locationId: string;
  readonly customerId: string;
  readonly deliveryAddressId: string;
  readonly priceListId: string;
  readonly notes: string;
  readonly lines: readonly DraftLine[];
  /** Layaway only. */
  readonly depositAmount: string;
  readonly depositMethod: PayMethod;
  readonly depositReference: string;
  readonly instalments: string;
}

export interface OrderBody {
  readonly channel: Channel;
  readonly kind: OrderKind;
  readonly fulfilment: Fulfilment;
  readonly branchId: string;
  readonly locationId: string;
  readonly customerId: string | null;
  readonly deliveryAddressId: string | null;
  readonly priceListId: string;
  readonly notes: string;
  readonly lines: readonly LineBody[];
  readonly deposit?: {
    readonly amountMinor: number;
    readonly method: PayMethod;
    readonly reference: string;
  };
  readonly instalments?: number;
}

/** Order request. A layaway needs a customer, a deposit and its instalment count; a standard order takes neither. */
export function buildOrder(f: OrderForm, currency: string): Built<OrderBody> {
  const errors = new Map<string, string>();
  if (f.branchId === "") errors.set("branchId", "Pick a branch.");
  if (f.locationId === "") errors.set("locationId", "Pick a location.");
  if (f.priceListId === "") errors.set("priceListId", "Pick a price list.");
  const customerId = optionalId(
    f.customerId,
    errors,
    "customerId",
    "Enter the customer's id, or leave it blank.",
  );
  const deliveryAddressId = optionalId(
    f.deliveryAddressId,
    errors,
    "deliveryAddressId",
    "Enter the address's id.",
  );
  if (f.fulfilment === "delivery" && deliveryAddressId === null && !errors.has("deliveryAddressId"))
    errors.set("deliveryAddressId", "Delivery needs an address id.");
  if (f.kind === "layaway" && customerId === null && !errors.has("customerId"))
    errors.set("customerId", "A layaway needs a customer.");
  const lines = buildLines(f.lines, errors);
  const notes = f.notes.trim();
  if (notes.length > NOTES_MAX)
    errors.set("notes", `Keep the notes to ${String(NOTES_MAX)} characters.`);

  let deposit: OrderBody["deposit"];
  let instalments: number | undefined;
  if (f.kind === "layaway") {
    const amount = buildAmount(f.depositAmount, currency);
    if (amount.ok)
      deposit = {
        amountMinor: amount.minor,
        method: f.depositMethod,
        reference: f.depositReference.trim(),
      };
    else errors.set("depositAmount", amount.message);
    const n = f.instalments.trim();
    if (!DIGITS_RE.test(n) || Number(n) < 1 || Number(n) > 24)
      errors.set("instalments", "Enter a number of instalments from 1 to 24.");
    else instalments = Number(n);
  }
  if (errors.size > 0) return { ok: false, errors };
  return {
    ok: true,
    body: {
      channel: f.channel,
      kind: f.kind,
      fulfilment: f.fulfilment,
      branchId: f.branchId,
      locationId: f.locationId,
      customerId,
      deliveryAddressId: f.fulfilment === "delivery" ? deliveryAddressId : null,
      priceListId: f.priceListId,
      notes,
      lines,
      ...(deposit === undefined ? {} : { deposit }),
      ...(instalments === undefined ? {} : { instalments }),
    },
  };
}

export interface ConvertForm {
  readonly channel: Channel;
  readonly fulfilment: Fulfilment;
  readonly deliveryAddressId: string;
}

export interface ConvertBody {
  readonly channel: Channel;
  readonly fulfilment: Fulfilment;
  readonly deliveryAddressId: string | null;
}

export function buildConvert(f: ConvertForm): Built<ConvertBody> {
  const errors = new Map<string, string>();
  const deliveryAddressId = optionalId(
    f.deliveryAddressId,
    errors,
    "deliveryAddressId",
    "Enter the address's id.",
  );
  if (f.fulfilment === "delivery" && deliveryAddressId === null && !errors.has("deliveryAddressId"))
    errors.set("deliveryAddressId", "Delivery needs an address id.");
  if (errors.size > 0) return { ok: false, errors };
  return {
    ok: true,
    body: {
      channel: f.channel,
      fulfilment: f.fulfilment,
      deliveryAddressId: f.fulfilment === "delivery" ? deliveryAddressId : null,
    },
  };
}

// ---- errors ----

/**
 * What a failed order action says. 409 is a business rule (short of stock, unpaid, wrong status): the API's own
 * sentence is shown. 404 is "not allowed or gone" (unauthorised reads 404).
 */
export function orderErrorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 404) return "You may not do this, or it is already gone.";
    if (err.status === 409)
      return err.problem.detail ?? "This cannot be done in the current state.";
    if (err.status === 412) return "This changed while you were looking. Reload and try again.";
    if (err.status === 422) return err.problem.detail ?? "Check the highlighted fields.";
    return err.message;
  }
  return err instanceof Error ? err.message : fallback;
}

/**
 * After a failed attempt: a definite refusal (4xx, not applied) gets a fresh key so the fixed retry is a new request.
 * A lost answer (no response, 5xx) keeps the key, so a retry replays instead of applying twice.
 */
export function settleKey(keyFor: { readonly done: () => void }, err: unknown): void {
  if (isRefusal(err)) keyFor.done();
}

/** One action POST behind a confirm dialog: a refusal's own sentence reaches the dialog's error line. */
export async function postOrderAction(
  path: `/v1/${string}`,
  body: object,
  key: string,
  fallback: string,
): Promise<void> {
  try {
    await api("POST", path, { body, idempotencyKey: key });
  } catch (err) {
    throw new Error(orderErrorText(err, fallback), { cause: err });
  }
}
