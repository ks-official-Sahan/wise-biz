import { appendAudit, appendOutbox } from "@wise-biz/db";

import { writePayment } from "./orders.ts";

import type { OrdersCtx } from "./shared.ts";
import type { TxHandle } from "@wise-biz/db";

/** What an order still owes, for a payment intent (structural, so payments never imports orders). */
export interface BalanceDue {
  readonly currency: string;
  readonly dueMinor: number;
  readonly open: boolean;
}

/** A payment a gateway confirmed by signed webhook; the payments module owns its idempotency (gateway event id). */
export interface GatewayPayment {
  readonly tenantId: string;
  readonly orderId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly method: "card" | "transfer";
  readonly reference: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

export type GatewayPaymentResult =
  | { accepted: true }
  | { accepted: false; reason: "not_found" | "closed" | "currency" | "overpaid" };

/** Background jobs and webhooks act as this user id; audit and events name the payments module as the actor. */
const SYSTEM_USER = "00000000-0000-7000-8000-000000000001";
const ACTOR = { type: "system", id: "payments" } as const;

interface Row {
  order_no: string;
  currency: string;
  status: string;
  total_minor: string;
  paid_minor: string;
}

const closed = (status: string) => status === "completed" || status === "cancelled";

async function loadMoney(
  tx: TxHandle,
  tenantId: string,
  orderId: string,
  lock: boolean,
): Promise<Row | undefined> {
  const r = await tx.query<Row>(
    `select order_no::text as order_no, currency, status, total_minor::text as total_minor, paid_minor::text as paid_minor
       from orders.orders where tenant_id = $1 and id = $2${lock ? " for update" : ""}`,
    [tenantId, orderId],
  );
  return r.rows[0];
}

/** The amount an order still owes, or null when it does not exist in this tenant. */
export async function balanceDue(
  tx: TxHandle,
  tenantId: string,
  orderId: string,
): Promise<BalanceDue | null> {
  const o = await loadMoney(tx, tenantId, orderId, false);
  if (!o) return null;
  return {
    currency: o.currency,
    dueMinor: Number(o.total_minor) - Number(o.paid_minor),
    open: !closed(o.status),
  };
}

/**
 * Records a gateway-confirmed payment against the order under a row lock, with the same rules as a staff payment
 * (closed orders and overpayment refused). A refusal is a value, not an error: the caller refunds the money.
 */
export async function recordGatewayPayment(
  tx: TxHandle,
  p: GatewayPayment,
): Promise<GatewayPaymentResult> {
  const o = await loadMoney(tx, p.tenantId, p.orderId, true);
  if (!o) return { accepted: false, reason: "not_found" };
  if (closed(o.status)) return { accepted: false, reason: "closed" };
  if (o.currency !== p.currency) return { accepted: false, reason: "currency" };
  const paid = Number(o.paid_minor);
  const total = Number(o.total_minor);
  if (paid + p.amountMinor > total) return { accepted: false, reason: "overpaid" };
  const kind = paid + p.amountMinor === total ? "balance" : paid === 0 ? "deposit" : "installment";
  const ctx: OrdersCtx = {
    tenant: { tenantId: p.tenantId, requestId: p.requestId },
    userId: SYSTEM_USER,
    requestId: p.requestId,
    now: p.now,
    ids: p.ids,
    actor: ACTOR,
  };
  const event = await writePayment(
    tx,
    ctx,
    {
      id: p.orderId,
      orderNo: Number(o.order_no),
      currency: o.currency,
      totalMinor: total,
      paidBefore: paid,
    },
    kind,
    { amountMinor: p.amountMinor, method: p.method, reference: p.reference },
  );
  await appendAudit(tx, [
    {
      action: "orders.payment.recorded",
      entity: "orders.order",
      entityId: p.orderId,
      after: {
        kind,
        method: p.method,
        amountMinor: p.amountMinor,
        paidMinor: paid + p.amountMinor,
      },
      actorType: ACTOR.type,
      actorId: ACTOR.id,
      requestId: p.requestId,
    },
  ]);
  await appendOutbox(tx, [event]);
  return { accepted: true };
}
