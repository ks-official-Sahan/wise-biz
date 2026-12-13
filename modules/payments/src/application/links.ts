import { PaymentLinkCreatedV1, PaymentLinkRevokedV1 } from "../events.ts";
import { PAY_LINK_TTL_MS } from "../port.ts";

import { toCtx } from "./intents.ts";
import { acceptsOnline } from "./online.ts";
import { auditEntry, conflict, notFound, paymentsEvent } from "./shared.ts";

import type { PayLinkRow, PaymentsDeps } from "../port.ts";
import type { CreateLink, LinkView } from "../schemas.ts";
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

const view = (r: PayLinkRow, now: Date): LinkView => ({
  id: r.id,
  orderId: r.orderId,
  amountMinor: r.amountMinor,
  expiresAt: r.expiresAt.toISOString(),
  createdAt: r.createdAt.toISOString(),
  revokedAt: r.revokedAt?.toISOString() ?? null,
  status: r.revokedAt !== null ? "revoked" : r.expiresAt <= now ? "expired" : "active",
});

/** An order's pay links, newest first, without their codes. */
export async function listLinks(
  tx: TxHandle,
  tenantId: string,
  orderId: string,
  deps: PaymentsDeps,
  now: Date,
): Promise<{ items: LinkView[] }> {
  if (deps.payLinks === undefined) return { items: [] };
  return { items: (await deps.payLinks.list(tx, tenantId, orderId)).map((r) => view(r, now)) };
}

/** Revokes a pay link: its page stops working at once. 404 unknown; 409 already revoked. */
export async function revokeLinkCommand(
  tx: TxHandle,
  c: CommandContext,
  id: string,
  deps: PaymentsDeps,
): Promise<CommandResult> {
  if (deps.payLinks === undefined) throw notFound();
  const ctx = toCtx(c);
  const out = await deps.payLinks.revoke(tx, ctx.tenantId, id, ctx.actor.id, ctx.now);
  if (out === undefined) throw notFound();
  if (!out.revoked) throw conflict("link is already revoked");
  const data = { linkId: id, orderId: out.row.orderId };
  return {
    status: 200,
    body: view(out.row, ctx.now),
    audit: [auditEntry(ctx, "payments.link.revoked", "payments.link", id, data)],
    events: [paymentsEvent(PaymentLinkRevokedV1, ctx, id, data)],
  };
}
