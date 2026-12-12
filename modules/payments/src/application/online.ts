import { appendAudit, appendOutbox } from "@wise-biz/db";

import { attachGateway, insertIntent } from "./intents.ts";
import { SYSTEM_ACTOR, conflict, notFound, queueRefund } from "./shared.ts";

import type { PaymentsDeps } from "../port.ts";
import type { Ctx } from "./shared.ts";
import type { TxHandle } from "@wise-biz/db";
import type pg from "pg";

/** Someone paying an order online without a staff session: a signed-in shopper (P2-08b) or a pay link (P2-08b-4). */
export interface PayCtx {
  readonly tenantId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

/** A signed-in shopper paying their own order (P2-08b). Ownership is checked by the storefront before calling. */
export interface ShopperPayCtx extends PayCtx {
  readonly customerId: string;
}

// Shoppers and links are not users: the intent is opened by the system on their behalf. A link acts as itself, so
// each link reuses only its own intent.
const ctxOf = (t: PayCtx, actorId: string = SYSTEM_ACTOR): Ctx => ({
  tenantId: t.tenantId,
  requestId: t.requestId,
  now: t.now,
  ids: t.ids,
  actor: { type: "system", id: actorId },
});

/** True when the configured gateway can take a hosted card payment in `currency`. */
export function acceptsOnline(deps: PaymentsDeps, currency: string): boolean {
  const caps = deps.gateway?.capabilities;
  if (!caps?.methods.includes("card_online")) return false;
  return caps.currencies.includes("*") || caps.currencies.includes(currency);
}

/**
 * Inside the caller's tx: reuse the order's live card intent for this payer and amount, else open one. The amount is
 * the balance due, or `by.amountMinor` capped by it. A per-order advisory lock serialises double clicks. Audit and
 * outbox rows go in the same tx.
 */
export async function openOrderIntent(
  tx: TxHandle,
  deps: PaymentsDeps,
  t: PayCtx,
  orderId: string,
  by: { actorId: string; amountMinor?: number } = { actorId: SYSTEM_ACTOR },
): Promise<string> {
  const gw = deps.gateway;
  if (gw === undefined) throw conflict("online payment is not available");
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `payments:order:${t.tenantId}:${orderId}`,
  ]);
  const due = await deps.orders.balanceDue(tx, t.tenantId, orderId);
  if (due === null) throw notFound();
  if (!due.open || due.dueMinor <= 0) throw conflict("order is not open for payment");
  if (!acceptsOnline(deps, due.currency)) throw conflict("online payment is not available");
  const amountMinor = Math.min(by.amountMinor ?? due.dueMinor, due.dueMinor);

  const live = await tx.query<{ id: string }>(
    `select id from payments.intents
      where tenant_id = $1 and order_id = $2 and method = 'card_online' and state in ('created', 'pending')
        and amount_minor = $3 and currency = $4 and expires_at > $5 and created_by = $6
      order by id desc limit 1`,
    // Only reuse this payer's intent: a staff-opened or another link's one carries a different return URL.
    [t.tenantId, orderId, amountMinor, due.currency, t.now, by.actorId],
  );
  if (live.rows[0] !== undefined) return live.rows[0].id;

  const ctx = ctxOf(t, by.actorId);
  const row = await insertIntent(tx, ctx, deps, {
    orderId,
    amountMinor,
    currency: due.currency,
    method: "card_online",
    provider: gw.provider,
  });
  await appendAudit(tx, [row.audit]);
  await appendOutbox(tx, [row.event]);
  return row.id;
}

/** After commit: open the hosted page at the gateway. Undefined when the gateway is down or the intent is not live. */
export async function orderRedirect(
  pool: pg.Pool,
  deps: PaymentsDeps,
  t: PayCtx,
  intentId: string,
  returnUrl: string,
  log: { error(o: object, m?: string): void },
): Promise<string | undefined> {
  const view = await attachGateway(pool, deps, ctxOf(t), intentId, log, returnUrl);
  return view?.state === "pending" ? (view.redirectUrl ?? undefined) : undefined;
}

/** A stored pay link as the shortlinks module reads it back. */
export interface LinkRef {
  readonly id: string;
  readonly orderId: string;
  readonly amountMinor: number | null;
}

/** Read-only, in the caller's tx: what opening the link would charge now, or undefined when nothing can be paid. */
export async function quoteLink(
  tx: TxHandle,
  deps: PaymentsDeps,
  tenantId: string,
  link: Pick<LinkRef, "orderId" | "amountMinor">,
): Promise<{ currency: string; amountMinor: number } | undefined> {
  if (deps.gateway === undefined) return undefined;
  const due = await deps.orders.balanceDue(tx, tenantId, link.orderId);
  if (due === null || !due.open || due.dueMinor <= 0 || !acceptsOnline(deps, due.currency))
    return undefined;
  return {
    currency: due.currency,
    amountMinor: Math.min(link.amountMinor ?? due.dueMinor, due.dueMinor),
  };
}

/** Inside the caller's tx: open (or reuse) the link's own intent. */
export const openLinkIntent = (tx: TxHandle, deps: PaymentsDeps, t: PayCtx, link: LinkRef) =>
  openOrderIntent(tx, deps, t, link.orderId, {
    actorId: link.id,
    ...(link.amountMinor === null ? {} : { amountMinor: link.amountMinor }),
  });

/** Staff cancelling an order: the user who cancels it. */
export interface OrderRefundCtx {
  readonly tenantId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

/**
 * Inside the orders cancel tx: queue gateway refunds for up to `amountMinor` of the order's online captures, newest
 * first, reserving each on its intent. Returns the amount queued per order payment method (a card capture was
 * recorded as `card`, a QR one as `transfer`); the caller refunds the rest outside the gateway.
 * Index: intents_order_idx (tenant_id, order_id, id). Locks order -> intents, the same order as the webhook's
 * capture (which waits on the order row while holding a pending intent this query skips).
 */
export async function refundOrderCaptures(
  tx: TxHandle,
  t: OrderRefundCtx,
  req: { orderId: string; currency: string; amountMinor: number },
): Promise<{ card: number; transfer: number }> {
  const out = { card: 0, transfer: 0 };
  if (req.amountMinor <= 0) return out;
  const ctx: Ctx = {
    tenantId: t.tenantId,
    requestId: t.requestId,
    now: t.now,
    ids: t.ids,
    actor: { type: "user", id: t.userId },
  };
  const rows = await tx.query<{ id: string; currency: string; method: string; left: string }>(
    `select id, currency, method, (captured_minor - refunded_minor)::text as left from payments.intents
      where tenant_id = $1 and order_id = $2 and currency = $3 and state = 'succeeded' and captured_minor > refunded_minor
      order by id desc for update`,
    [t.tenantId, req.orderId, req.currency],
  );
  let rest = req.amountMinor;
  const queued: Awaited<ReturnType<typeof queueRefund>>[] = [];
  for (const r of rows.rows) {
    if (rest === 0) break;
    const amount = Math.min(rest, Number(r.left));
    queued.push(await queueRefund(tx, ctx, r, amount, "order_closed", true));
    out[r.method === "qr" ? "transfer" : "card"] += amount;
    rest -= amount;
  }
  if (queued.length > 0) {
    await appendAudit(
      tx,
      queued.map((q) => q.audit),
    );
    await appendOutbox(
      tx,
      queued.map((q) => q.event),
    );
  }
  return out;
}
