import { appendAudit, appendOutbox } from "@wise-biz/db";

import { attachGateway, insertIntent } from "./intents.ts";
import { SYSTEM_ACTOR, conflict, notFound } from "./shared.ts";

import type { PaymentsDeps } from "../port.ts";
import type { Ctx } from "./shared.ts";
import type { TxHandle } from "@wise-biz/db";
import type pg from "pg";

/** A signed-in shopper paying their own order (P2-08b). Ownership is checked by the storefront before calling. */
export interface ShopperPayCtx {
  readonly tenantId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
  readonly customerId: string;
}

// Shoppers are not users: the intent is opened by the system on their behalf.
const ctxOf = (t: ShopperPayCtx): Ctx => ({
  tenantId: t.tenantId,
  requestId: t.requestId,
  now: t.now,
  ids: t.ids,
  actor: { type: "system", id: SYSTEM_ACTOR },
});

/** True when the configured gateway can take a hosted card payment in `currency`. */
export function acceptsOnline(deps: PaymentsDeps, currency: string): boolean {
  const caps = deps.gateway?.capabilities;
  if (!caps?.methods.includes("card_online")) return false;
  return caps.currencies.includes("*") || caps.currencies.includes(currency);
}

/**
 * Inside the storefront's tx: reuse the order's live card intent for the current balance, else open one. A per-order
 * advisory lock serialises double clicks. Audit and outbox rows go in the same tx.
 */
export async function openOrderIntent(
  tx: TxHandle,
  deps: PaymentsDeps,
  t: ShopperPayCtx,
  orderId: string,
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

  const live = await tx.query<{ id: string }>(
    `select id from payments.intents
      where tenant_id = $1 and order_id = $2 and method = 'card_online' and state in ('created', 'pending')
        and amount_minor = $3 and currency = $4 and expires_at > $5 and created_by = $6
      order by id desc limit 1`,
    // Only reuse a shopper intent: a staff-opened one carries the staff return URL.
    [t.tenantId, orderId, due.dueMinor, due.currency, t.now, SYSTEM_ACTOR],
  );
  if (live.rows[0] !== undefined) return live.rows[0].id;

  const ctx = ctxOf(t);
  const row = await insertIntent(tx, ctx, deps, {
    orderId,
    amountMinor: due.dueMinor,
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
  t: ShopperPayCtx,
  intentId: string,
  returnUrl: string,
  log: { error(o: object, m?: string): void },
): Promise<string | undefined> {
  const view = await attachGateway(pool, deps, ctxOf(t), intentId, log, returnUrl);
  return view?.state === "pending" ? (view.redirectUrl ?? undefined) : undefined;
}
