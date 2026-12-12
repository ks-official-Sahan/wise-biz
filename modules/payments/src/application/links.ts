import { PaymentLinkCreatedV1 } from "../events.ts";
import { PAY_LINK_TTL_MS } from "../port.ts";

import { toCtx } from "./intents.ts";
import { acceptsOnline } from "./online.ts";
import { auditEntry, conflict, notFound, paymentsEvent } from "./shared.ts";

import type { PaymentsDeps } from "../port.ts";
import type { CreateLink } from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";

/**
 * Staff share a pay link for an order (P2-08b-4). No intent yet: the shopper's first POST on the link opens one for
 * what is due then. The code is a bearer secret, so it stays out of the audit row and the event.
 */
export async function createLinkCommand(
  tx: TxHandle,
  c: CommandContext,
  input: CreateLink,
  deps: PaymentsDeps,
): Promise<CommandResult> {
  const issuer = deps.payLinks;
  if (deps.gateway === undefined || issuer === undefined)
    throw conflict("payment links are not configured");
  const ctx = toCtx(c);
  const due = await deps.orders.balanceDue(tx, ctx.tenantId, input.orderId);
  if (due === null) throw notFound();
  if (!due.open || due.dueMinor <= 0) throw conflict("order is not open for payment");
  if (input.amountMinor !== undefined && input.amountMinor > due.dueMinor)
    throw conflict("amount exceeds the balance due");
  if (!acceptsOnline(deps, due.currency)) throw conflict("online payment is not available");

  const id = ctx.ids.uuidv7();
  const amountMinor = input.amountMinor ?? null;
  const expiresAt = new Date(ctx.now.getTime() + PAY_LINK_TTL_MS);
  const { code, url } = await issuer.issue(tx, {
    id,
    tenantId: ctx.tenantId,
    orderId: input.orderId,
    amountMinor,
    expiresAt,
    createdBy: ctx.actor.id,
    now: ctx.now,
  });
  const data = {
    linkId: id,
    orderId: input.orderId,
    amountMinor,
    currency: due.currency,
    expiresAt: expiresAt.toISOString(),
  };
  return {
    status: 201,
    body: {
      id,
      orderId: input.orderId,
      code,
      url,
      amountMinor,
      currency: due.currency,
      expiresAt: data.expiresAt,
    },
    audit: [auditEntry(ctx, "payments.link.created", "payments.link", id, data)],
    events: [paymentsEvent(PaymentLinkCreatedV1, ctx, id, data)],
  };
}
