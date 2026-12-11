import { appendAudit, appendOutbox } from "@wise-biz/db";

import { CreateOrderSchema } from "../schemas.ts";

import { createOrderCommand, loadOrderView } from "./orders.ts";
import { notFound } from "./shared.ts";

import type { OrderView } from "./orders.ts";
import type { OrdersDeps } from "../port.ts";
import type { OrdersCtx } from "./shared.ts";
import type { TxHandle } from "@wise-biz/db";

/** A signed-in shopper, as the storefront's public routes know them (structural, so modules never import each other). */
export interface ShopperOrderContext {
  readonly tenantId: string;
  readonly customerId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

/** Where the site's pickup orders go and how they are priced: the site's settings, never the shopper's input. */
export interface ShopperOrderInput {
  readonly branchId: string;
  readonly locationId: string;
  readonly priceListId: string;
  readonly notes: string;
  readonly lines: readonly { variantId: string; qty: string }[];
}

const ACTOR = { type: "system", id: "storefront" } as const;

/** The shopper is the creator of record; events and audit name the storefront, not a staff user. */
const ctxOf = (t: ShopperOrderContext): OrdersCtx => ({
  tenant: { tenantId: t.tenantId, requestId: t.requestId },
  userId: t.customerId,
  requestId: t.requestId,
  now: t.now,
  ids: t.ids,
  actor: ACTOR,
});

/**
 * A pay-at-pickup order, left pending for staff to confirm (stock is held on confirm, as for phone orders). Prices come
 * from the price list, never the client. The caller owns idempotency (the public route's key).
 */
export async function createFromStorefront(
  tx: TxHandle,
  deps: OrdersDeps,
  t: ShopperOrderContext,
  input: ShopperOrderInput,
): Promise<OrderView> {
  const b = CreateOrderSchema.parse({
    channel: "storefront",
    kind: "standard",
    fulfilment: "pickup",
    branchId: input.branchId,
    locationId: input.locationId,
    customerId: t.customerId,
    priceListId: input.priceListId,
    notes: input.notes,
    lines: input.lines,
  });
  const r = await createOrderCommand(tx, ctxOf(t), b, deps);
  await appendAudit(
    tx,
    r.audit.map((a) => ({
      ...a,
      actorType: ACTOR.type,
      actorId: ACTOR.id,
      requestId: t.requestId,
    })),
  );
  await appendOutbox(tx, r.events ?? []);
  return r.body as OrderView;
}

/** The shopper's own order; another shopper's, or an unknown id, is not found (AGENTS.md rule 7). */
export async function getForShopper(
  tx: TxHandle,
  t: ShopperOrderContext,
  id: string,
): Promise<OrderView> {
  const o = await loadOrderView(tx, t.tenantId, id);
  if (o.customerId !== t.customerId || o.channel !== "storefront") notFound();
  return o;
}
