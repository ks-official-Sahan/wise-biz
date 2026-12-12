import {
  canTransition,
  layawayMinDeposit,
  layawaySchedule,
  refundOnCancel,
  type OrderStatus,
} from "../domain/order.ts";
import {
  OrderCancelledV1,
  OrderCompletedV1,
  OrderCreatedV1,
  OrderStatusChangedV1,
  PaymentRecordedV1,
} from "../events.ts";

import { insertLines, loadLines, priceLines } from "./lines.ts";
import { enqueueMessage } from "./messages.ts";
import { getSettings } from "./settings.ts";
import {
  conflict,
  decodeCursor,
  invalid,
  iso,
  nextNo,
  notFound,
  one,
  orderRef,
  ordersEvent,
  page,
  today,
} from "./shared.ts";

import type { FrozenLine, LineView } from "./lines.ts";
import type { OrdersDeps } from "../port.ts";
import type {
  AdvanceSchema,
  CompleteSchema,
  CreateOrderSchema,
  OrderListQuery,
  PaymentSchema,
} from "../schemas.ts";
import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

type Channel = "counter" | "phone" | "storefront";
type Kind = "standard" | "layaway";
type Fulfilment = "pickup" | "delivery";

export interface OrderRow {
  id: string;
  order_no: string;
  channel: Channel;
  kind: Kind;
  fulfilment: Fulfilment;
  status: OrderStatus;
  outcome: "picked_up" | "delivered" | null;
  branch_id: string;
  location_id: string;
  customer_id: string | null;
  delivery_address_id: string | null;
  quote_id: string | null;
  price_list_id: string;
  currency: string;
  discount_minor: string;
  tax_minor: string;
  total_minor: string;
  paid_minor: string;
  hold_expires_at: Date | null;
  notes: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}
export const COLS = `id, order_no::text as order_no, channel, kind, fulfilment, status, outcome, branch_id, location_id,
  customer_id, delivery_address_id, quote_id, price_list_id, currency, discount_minor::text as discount_minor,
  tax_minor::text as tax_minor, total_minor::text as total_minor, paid_minor::text as paid_minor, hold_expires_at,
  notes, version, created_at, updated_at`;

interface PaymentRow {
  order_id: string;
  id: string;
  kind: "deposit" | "installment" | "balance" | "refund";
  amount_minor: string;
  method: "cash" | "card" | "transfer" | "other";
  reference: string;
  recorded_at: Date;
}

export interface OrderView {
  id: string;
  orderNo: number;
  orderRef: string;
  channel: Channel;
  kind: Kind;
  fulfilment: Fulfilment;
  status: OrderStatus;
  outcome: "picked_up" | "delivered" | null;
  branchId: string;
  locationId: string;
  customerId: string | null;
  deliveryAddressId: string | null;
  quoteId: string | null;
  priceListId: string;
  currency: string;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
  paidMinor: number;
  /** What cancelling now would refund (a layaway keeps its fee); 0 once closed. Cancel needs orders:refund when > 0. */
  cancelRefundMinor: number;
  holdExpiresAt: string | null;
  notes: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  lines: LineView[];
  payments: {
    id: string;
    kind: PaymentRow["kind"];
    amountMinor: number;
    method: PaymentRow["method"];
    reference: string;
    recordedAt: string;
  }[];
  schedule: { seq: number; dueOn: string; amountMinor: number }[];
}

/** Payments and schedule for many orders, one query each. Index: payments_order_idx / schedule primary key. */
async function related(tx: TxHandle, tenantId: string, ids: readonly string[]) {
  const pay = new Map<string, PaymentRow[]>();
  const sched = new Map<string, OrderView["schedule"]>();
  if (ids.length === 0) return { pay, sched };
  // One pg client runs one query at a time: sequential, not Promise.all.
  const p = await tx.query<PaymentRow>(
    `select order_id, id, kind, amount_minor::text as amount_minor, method, reference, recorded_at
         from orders.payments where tenant_id = $1 and order_id = any($2::uuid[]) order by order_id, id`,
    [tenantId, [...ids]],
  );
  const s = await tx.query<{ order_id: string; seq: number; due_on: string; amount_minor: string }>(
    `select order_id, seq, due_on::text as due_on, amount_minor::text as amount_minor
         from orders.schedule where tenant_id = $1 and order_id = any($2::uuid[]) order by order_id, seq`,
    [tenantId, [...ids]],
  );
  for (const x of p.rows) pay.set(x.order_id, [...(pay.get(x.order_id) ?? []), x]);
  for (const x of s.rows)
    sched.set(x.order_id, [
      ...(sched.get(x.order_id) ?? []),
      { seq: x.seq, dueOn: x.due_on, amountMinor: Number(x.amount_minor) },
    ]);
  return { pay, sched };
}

async function views(
  tx: TxHandle,
  tenantId: string,
  rows: readonly OrderRow[],
): Promise<OrderView[]> {
  const ids = rows.map((r) => r.id);
  const lines = await loadLines(tx, tenantId, "order", ids);
  const { pay, sched } = await related(tx, tenantId, ids);
  const open = (r: OrderRow) => canTransition(r.status, "cancelled");
  // One settings read, and only when a paid open layaway needs its fee.
  const feeBps = rows.some((r) => r.kind === "layaway" && open(r) && Number(r.paid_minor) > 0)
    ? (await getSettings(tx, tenantId)).layawayCancelFeeBps
    : 0;
  return rows.map((r) => ({
    id: r.id,
    orderNo: Number(r.order_no),
    orderRef: orderRef(Number(r.order_no)),
    channel: r.channel,
    kind: r.kind,
    fulfilment: r.fulfilment,
    status: r.status,
    outcome: r.outcome,
    branchId: r.branch_id,
    locationId: r.location_id,
    customerId: r.customer_id,
    deliveryAddressId: r.delivery_address_id,
    quoteId: r.quote_id,
    priceListId: r.price_list_id,
    currency: r.currency,
    discountMinor: Number(r.discount_minor),
    taxMinor: Number(r.tax_minor),
    totalMinor: Number(r.total_minor),
    paidMinor: Number(r.paid_minor),
    cancelRefundMinor: open(r)
      ? refundOnCancel({
          kind: r.kind,
          totalMinor: Number(r.total_minor),
          paidMinor: Number(r.paid_minor),
          feeBps,
        })
      : 0,
    holdExpiresAt: iso(r.hold_expires_at),
    notes: r.notes,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    lines: lines.get(r.id) ?? [],
    payments: (pay.get(r.id) ?? []).map((p) => ({
      id: p.id,
      kind: p.kind,
      amountMinor: Number(p.amount_minor),
      method: p.method,
      reference: p.reference,
      recordedAt: p.recorded_at.toISOString(),
    })),
    schedule: sched.get(r.id) ?? [],
  }));
}

async function loadRow(
  tx: TxHandle,
  tenantId: string,
  id: string,
  lock: boolean,
): Promise<OrderRow> {
  const r = await tx.query<OrderRow>(
    `select ${COLS} from orders.orders where tenant_id = $1 and id = $2${lock ? " for update" : ""}`,
    [tenantId, id],
  );
  return r.rows[0] ?? notFound();
}

export async function loadOrderView(
  tx: TxHandle,
  tenantId: string,
  id: string,
): Promise<OrderView> {
  return one(await views(tx, tenantId, [await loadRow(tx, tenantId, id, false)]));
}

export const getOrder = loadOrderView;

export async function listOrders(
  tx: TxHandle,
  tenantId: string,
  q: z.infer<typeof OrderListQuery>,
) {
  const params: unknown[] = [tenantId];
  const where = ["tenant_id = $1"];
  if (q.status !== undefined) {
    params.push(q.status);
    where.push(`status = $${String(params.length)}`);
  }
  if (q.channel !== undefined) {
    params.push(q.channel);
    where.push(`channel = $${String(params.length)}`);
  }
  if (q.after !== undefined) {
    params.push(decodeCursor(q.after));
    where.push(`id < $${String(params.length)}`);
  }
  params.push(q.limit + 1);
  // Newest first: UUIDv7 ids sort by creation time. Indexes: primary key, orders_status_idx, orders_channel_idx.
  const r = await tx.query<OrderRow>(
    `select ${COLS} from orders.orders where ${where.join(" and ")} order by id desc limit $${String(params.length)}`,
    params,
  );
  const p = page(r.rows, q.limit);
  return { items: await views(tx, tenantId, p.items), nextCursor: p.nextCursor };
}

// --- Writes ---

export interface NewOrder {
  channel: Channel;
  kind: Kind;
  fulfilment: Fulfilment;
  status: "pending" | "confirmed";
  branchId: string;
  locationId: string;
  customerId: string | null;
  deliveryAddressId: string | null;
  quoteId: string | null;
  priceListId: string;
  currency: string;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
  notes: string;
  lines: readonly FrozenLine[];
}

/** Inserts the order row (numbered) and its lines. The caller reserves stock and emits the events. */
export async function insertOrder(
  tx: TxHandle,
  ctx: CommandContext,
  o: NewOrder,
): Promise<{ id: string; orderNo: number }> {
  const tenantId = ctx.tenant.tenantId;
  const orderNo = await nextNo(tx, tenantId, "order");
  const id = ctx.ids.uuidv7();
  await tx.query(
    `insert into orders.orders (tenant_id, id, order_no, channel, kind, fulfilment, status, branch_id, location_id,
       customer_id, delivery_address_id, quote_id, price_list_id, currency, discount_minor, tax_minor, total_minor,
       notes, version, created_by, created_at, updated_at, confirmed_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 1, $19, $20, $20,
       case when $7 = 'confirmed' then $20::timestamptz end)`,
    [
      tenantId,
      id,
      orderNo,
      o.channel,
      o.kind,
      o.fulfilment,
      o.status,
      o.branchId,
      o.locationId,
      o.customerId,
      o.deliveryAddressId,
      o.quoteId,
      o.priceListId,
      o.currency,
      o.discountMinor,
      o.taxMinor,
      o.totalMinor,
      o.notes,
      ctx.userId,
      ctx.now,
    ],
  );
  await insertLines(tx, tenantId, "order", id, o.lines);
  return { id, orderNo };
}

export const createdEvent = (
  ctx: CommandContext,
  id: string,
  orderNo: number,
  o: NewOrder,
): OutboxEvent =>
  ordersEvent(OrderCreatedV1, ctx, `order/${id}`, {
    orderId: id,
    orderNo,
    channel: o.channel,
    kind: o.kind,
    fulfilment: o.fulfilment,
    customerId: o.customerId,
    quoteId: o.quoteId,
    branchId: o.branchId,
    locationId: o.locationId,
    currency: o.currency,
    totalMinor: o.totalMinor,
    status: o.status,
  });

const holdLines = (locationId: string, lines: readonly { variantId: string; qty: string }[]) =>
  lines.map((l, i) => ({ locationId, variantId: l.variantId, qty: l.qty, sourceLine: i + 1 }));

async function checkRefs(
  tx: TxHandle,
  tenantId: string,
  deps: OrdersDeps,
  branchId: string,
  locationId: string,
) {
  if (!(await deps.refs.branchExists(tx, tenantId, branchId)))
    invalid("branchId", "Unknown branch.");
  if (!(await deps.refs.locationExists(tx, tenantId, locationId)))
    invalid("locationId", "Unknown location.");
}

const statusChanged = (ctx: CommandContext, o: OrderRow, from: OrderStatus, to: OrderStatus) =>
  ordersEvent(OrderStatusChangedV1, ctx, `order/${o.id}`, {
    orderId: o.id,
    orderNo: Number(o.order_no),
    customerId: o.customer_id,
    from,
    to,
  });

export async function createOrderCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: z.infer<typeof CreateOrderSchema>,
  deps: OrdersDeps,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  await checkRefs(tx, tenantId, deps, b.branchId, b.locationId);
  const priced = await priceLines(tx, tenantId, deps.pricing, b.priceListId, b.lines, ctx.now);
  const layaway = b.kind === "layaway";
  const settings = await getSettings(tx, tenantId);
  const deposit = b.deposit;
  if (layaway && deposit !== undefined) {
    if (deposit.amountMinor < layawayMinDeposit(priced.totalMinor, settings.layawayMinDepositBps))
      invalid("deposit.amountMinor", "Below the minimum deposit.");
    if (deposit.amountMinor > priced.totalMinor)
      throw conflict("The deposit is more than the order total.");
  }
  const o: NewOrder = {
    channel: b.channel,
    kind: b.kind,
    fulfilment: b.fulfilment,
    // A layaway holds its stock from day one.
    status: layaway ? "confirmed" : "pending",
    branchId: b.branchId,
    locationId: b.locationId,
    customerId: b.customerId,
    deliveryAddressId: b.deliveryAddressId,
    quoteId: null,
    priceListId: b.priceListId,
    currency: priced.currency,
    discountMinor: priced.discountMinor,
    taxMinor: priced.taxMinor,
    totalMinor: priced.totalMinor,
    notes: b.notes,
    lines: priced.lines,
  };
  const { id, orderNo } = await insertOrder(tx, ctx, o);
  const events = [createdEvent(ctx, id, orderNo, o)];
  if (layaway && deposit !== undefined) {
    await deps.inventory.reserve(
      tx,
      ctx,
      { type: "order", id, expiresAt: null },
      holdLines(b.locationId, o.lines),
    );
    events.push(
      await writePayment(
        tx,
        ctx,
        { id, orderNo, currency: o.currency, totalMinor: o.totalMinor, paidBefore: 0 },
        "deposit",
        deposit,
      ),
    );
    const rows = layawaySchedule({
      totalMinor: o.totalMinor,
      depositMinor: deposit.amountMinor,
      instalments: b.instalments,
      maxDays: settings.layawayMaxDays,
      startOn: today(ctx.now),
    });
    if (rows.length > 0) {
      await tx.query(
        `insert into orders.schedule (tenant_id, order_id, seq, due_on, amount_minor)
         select $1, $2, x.seq, x.due_on::date, x.amount_minor
           from jsonb_to_recordset($3::jsonb) as x(seq int, due_on text, amount_minor bigint)`,
        [
          tenantId,
          id,
          JSON.stringify(
            rows.map((r) => ({ seq: r.seq, due_on: r.dueOn, amount_minor: r.amountMinor })),
          ),
        ],
      );
    }
  }
  const after = await loadOrderView(tx, tenantId, id);
  return {
    status: 201,
    body: after,
    audit: [
      {
        action: "orders.order.created",
        entity: "orders.order",
        entityId: id,
        after: summary(after),
      },
    ],
    events,
  };
}

/** Audit payload: ids, amounts and statuses only. */
const summary = (o: OrderView) => ({
  orderNo: o.orderNo,
  status: o.status,
  kind: o.kind,
  channel: o.channel,
  totalMinor: o.totalMinor,
  paidMinor: o.paidMinor,
});

/** The customer-message facts of an order row (business facts only). */
const subjectOf = (
  o: OrderRow,
  kind: "order_confirmed" | "order_ready" | "order_completed" | "order_cancelled",
) => ({
  kind,
  orderId: o.id,
  customerId: o.customer_id,
  branchId: o.branch_id,
  no: Number(o.order_no),
  currency: o.currency,
  totalMinor: Number(o.total_minor),
  fulfilment: o.fulfilment,
});

export async function confirmOrderCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  deps: OrdersDeps,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const o = await loadRow(tx, tenantId, id, true);
  if (!canTransition(o.status, "confirmed"))
    throw conflict(`An order that is ${o.status} cannot be confirmed.`);
  const lines = (await loadLines(tx, tenantId, "order", [id])).get(id) ?? [];
  const settings = await getSettings(tx, tenantId);
  // Only an unpaid storefront order is on a clock; everything else holds until it is fulfilled or cancelled.
  const expiresAt =
    o.channel === "storefront" && Number(o.paid_minor) === 0
      ? new Date(ctx.now.getTime() + settings.reservationTtlMinutes * 60_000)
      : null;
  // Not enough stock throws CONFLICT here and the whole transaction (status change included) rolls back.
  await deps.inventory.reserve(
    tx,
    ctx,
    { type: "order", id, expiresAt },
    holdLines(o.location_id, lines),
  );
  await tx.query(
    `update orders.orders set status = 'confirmed', confirmed_at = $3, hold_expires_at = $4, version = version + 1,
       updated_at = $3 where tenant_id = $1 and id = $2`,
    [tenantId, id, ctx.now, expiresAt],
  );
  await enqueueMessage(tx, ctx, deps.docs, subjectOf(o, "order_confirmed"));
  return {
    status: 200,
    body: await loadOrderView(tx, tenantId, id),
    audit: [
      {
        action: "orders.order.confirmed",
        entity: "orders.order",
        entityId: id,
        before: { status: o.status },
        after: { status: "confirmed", holdExpiresAt: iso(expiresAt) },
      },
    ],
    events: [statusChanged(ctx, o, o.status, "confirmed")],
  };
}

export async function advanceOrderCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: z.infer<typeof AdvanceSchema>,
  deps: Pick<OrdersDeps, "docs">,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const o = await loadRow(tx, tenantId, id, true);
  if (!canTransition(o.status, b.to))
    throw conflict(`An order cannot go from ${o.status} to ${b.to}.`);
  await tx.query(
    `update orders.orders set status = $3, version = version + 1, updated_at = $4 where tenant_id = $1 and id = $2`,
    [tenantId, id, b.to, ctx.now],
  );
  if (b.to === "ready") await enqueueMessage(tx, ctx, deps.docs, subjectOf(o, "order_ready"));
  return {
    status: 200,
    body: await loadOrderView(tx, tenantId, id),
    audit: [
      {
        action: "orders.order.advanced",
        entity: "orders.order",
        entityId: id,
        before: { status: o.status },
        after: { status: b.to },
      },
    ],
    events: [statusChanged(ctx, o, o.status, b.to)],
  };
}

export async function completeOrderCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: z.infer<typeof CompleteSchema>,
  deps: OrdersDeps,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const o = await loadRow(tx, tenantId, id, true);
  if (!canTransition(o.status, "completed"))
    throw conflict(`An order that is ${o.status} cannot be completed.`);
  if (Number(o.paid_minor) < Number(o.total_minor)) throw conflict("The order is not fully paid.");
  if ((b.outcome === "picked_up") !== (o.fulfilment === "pickup"))
    invalid(
      "outcome",
      `A ${o.fulfilment} order ends ${o.fulfilment === "pickup" ? "picked_up" : "delivered"}.`,
    );
  // Stock leaves as sale movements in this same transaction.
  const out = await deps.inventory.commitReservations(tx, ctx, {
    type: "order",
    id,
    occurredAt: ctx.now,
  });
  await tx.query(
    `update orders.orders set status = 'completed', outcome = $3, completed_at = $4, hold_expires_at = null,
       version = version + 1, updated_at = $4 where tenant_id = $1 and id = $2`,
    [tenantId, id, b.outcome, ctx.now],
  );
  await enqueueMessage(tx, ctx, deps.docs, subjectOf(o, "order_completed"));
  return {
    status: 200,
    body: await loadOrderView(tx, tenantId, id),
    audit: [
      {
        action: "orders.order.completed",
        entity: "orders.order",
        entityId: id,
        before: { status: o.status },
        after: { status: "completed", outcome: b.outcome },
      },
    ],
    events: [
      ...out.events,
      statusChanged(ctx, o, o.status, "completed"),
      ordersEvent(OrderCompletedV1, ctx, `order/${id}`, {
        orderId: id,
        orderNo: Number(o.order_no),
        customerId: o.customer_id,
        outcome: b.outcome,
        currency: o.currency,
        totalMinor: Number(o.total_minor),
        paidMinor: Number(o.paid_minor),
      }),
    ],
  };
}

/**
 * Cancels one locked order: releases its holds, refunds per the rules (a layaway keeps its fee), writes the events.
 * Shared by the cancel command and the expiry sweep (which refunds nothing: only unpaid orders expire).
 */
export async function cancelLocked(
  tx: TxHandle,
  ctx: CommandContext,
  o: OrderRow,
  deps: {
    inventory: Pick<OrdersDeps["inventory"], "releaseReservations">;
    docs: Pick<OrdersDeps["docs"], "letterhead">;
    /** Absent in the expiry sweep: it never refunds. */
    gatewayRefunds?: OrdersDeps["gatewayRefunds"];
  },
  opts: { reason: "manual" | "hold_expired"; canRefund: boolean },
): Promise<{ events: OutboxEvent[]; refunded: number; retained: number }> {
  const tenantId = ctx.tenant.tenantId;
  const paid = Number(o.paid_minor);
  // Settings only when a paid layaway needs its fee: the expiry sweep (unpaid holds) never reads them.
  const feeBps =
    o.kind === "layaway" && paid > 0 ? (await getSettings(tx, tenantId)).layawayCancelFeeBps : 0;
  const refund = refundOnCancel({
    kind: o.kind,
    totalMinor: Number(o.total_minor),
    paidMinor: paid,
    feeBps,
  });
  if (refund > 0 && !opts.canRefund) notFound(); // refunding money needs orders:refund; unauthorized is 404
  await deps.inventory.releaseReservations(tx, ctx, { type: "order", id: o.id });
  const events = [statusChanged(ctx, o, o.status, "cancelled")];
  let paidAfter = paid;
  if (refund > 0) {
    if (deps.gatewayRefunds === undefined)
      throw new Error("cancelLocked: refund without gatewayRefunds");
    // Online captures go back through the gateway (queued in this tx); staff hand back the rest.
    const gw = await deps.gatewayRefunds.refund(
      tx,
      {
        tenantId,
        userId: ctx.userId,
        requestId: ctx.requestId,
        now: ctx.now,
        ids: ctx.ids,
      },
      { orderId: o.id, currency: o.currency, amountMinor: refund },
    );
    const parts = [
      { method: "card", amountMinor: gw.card, reference: "gateway" },
      { method: "transfer", amountMinor: gw.transfer, reference: "gateway" },
      { method: "other", amountMinor: refund - gw.card - gw.transfer, reference: "" },
    ] as const;
    for (const p of parts) {
      if (p.amountMinor <= 0) continue;
      events.push(
        await writePayment(
          tx,
          ctx,
          {
            id: o.id,
            orderNo: Number(o.order_no),
            currency: o.currency,
            totalMinor: Number(o.total_minor),
            paidBefore: paidAfter,
          },
          "refund",
          p,
        ),
      );
      paidAfter -= p.amountMinor;
    }
  }
  await tx.query(
    `update orders.orders set status = 'cancelled', cancelled_at = $3, hold_expires_at = null, version = version + 1,
       updated_at = $3 where tenant_id = $1 and id = $2`,
    [tenantId, o.id, ctx.now],
  );
  await enqueueMessage(tx, ctx, deps.docs, subjectOf(o, "order_cancelled"));
  events.push(
    ordersEvent(OrderCancelledV1, ctx, `order/${o.id}`, {
      orderId: o.id,
      orderNo: Number(o.order_no),
      customerId: o.customer_id,
      kind: o.kind,
      reason: opts.reason,
      refundedMinor: refund,
      retainedMinor: paidAfter,
    }),
  );
  return { events, refunded: refund, retained: paidAfter };
}

export async function cancelOrderCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  deps: OrdersDeps,
  canRefund: boolean,
): Promise<CommandResult> {
  const o = await loadRow(tx, ctx.tenant.tenantId, id, true);
  if (!canTransition(o.status, "cancelled"))
    throw conflict(`An order that is ${o.status} cannot be cancelled.`);
  const r = await cancelLocked(tx, ctx, o, deps, { reason: "manual", canRefund });
  return {
    status: 200,
    body: await loadOrderView(tx, ctx.tenant.tenantId, id),
    audit: [
      {
        action: "orders.order.cancelled",
        entity: "orders.order",
        entityId: id,
        before: { status: o.status },
        after: { status: "cancelled", refundedMinor: r.refunded, retainedMinor: r.retained },
      },
    ],
    events: r.events,
  };
}

/**
 * One insert-only payment row plus the paid_minor projection, in the caller's transaction. Returns the event.
 * `kind` refund stores the amount negative.
 */
export async function writePayment(
  tx: TxHandle,
  ctx: CommandContext,
  o: { id: string; orderNo: number; currency: string; totalMinor: number; paidBefore: number },
  kind: "deposit" | "installment" | "balance" | "refund",
  p: { amountMinor: number; method: "cash" | "card" | "transfer" | "other"; reference: string },
): Promise<OutboxEvent> {
  const tenantId = ctx.tenant.tenantId;
  const signed = kind === "refund" ? -p.amountMinor : p.amountMinor;
  const paymentId = ctx.ids.uuidv7();
  await tx.query(
    `insert into orders.payments (tenant_id, id, order_id, kind, amount_minor, method, reference, recorded_by, recorded_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [tenantId, paymentId, o.id, kind, signed, p.method, p.reference, ctx.userId, ctx.now],
  );
  const paidAfter = o.paidBefore + signed;
  await tx.query(
    // Paying anything ends the storefront hold clock: the customer is committed.
    `update orders.orders set paid_minor = $3::bigint, hold_expires_at = case when $3::bigint > 0 then null else hold_expires_at end,
       updated_at = $4 where tenant_id = $1 and id = $2`,
    [tenantId, o.id, paidAfter, ctx.now],
  );
  return ordersEvent(PaymentRecordedV1, ctx, `order/${o.id}`, {
    orderId: o.id,
    orderNo: o.orderNo,
    paymentId,
    kind,
    method: p.method,
    amountMinor: signed,
    currency: o.currency,
    paidMinor: paidAfter,
    totalMinor: o.totalMinor,
  });
}

export async function recordPaymentCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: z.infer<typeof PaymentSchema>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const o = await loadRow(tx, tenantId, id, true);
  if (o.status === "completed" || o.status === "cancelled")
    throw conflict(`An order that is ${o.status} takes no payments.`);
  const paid = Number(o.paid_minor);
  const total = Number(o.total_minor);
  if (paid + b.amountMinor > total)
    throw conflict("The payment is more than the amount still owed.");
  const event = await writePayment(
    tx,
    ctx,
    { id, orderNo: Number(o.order_no), currency: o.currency, totalMinor: total, paidBefore: paid },
    b.kind,
    b,
  );
  const after = await loadOrderView(tx, tenantId, id);
  return {
    status: 201,
    body: after,
    audit: [
      {
        action: "orders.payment.recorded",
        entity: "orders.order",
        entityId: id,
        after: {
          kind: b.kind,
          method: b.method,
          amountMinor: b.amountMinor,
          paidMinor: after.paidMinor,
        },
      },
    ],
    events: [event],
  };
}

export { loadRow, statusChanged };
