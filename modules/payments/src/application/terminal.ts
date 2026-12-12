import { appendAudit, appendOutbox } from "@wise-biz/db";

import { isOpen } from "../domain.ts";
import { IntentClaimedV1, ReconIssueResolvedV1 } from "../events.ts";

import { cancelOpenIntent, insertIntent } from "./intents.ts";
import {
  auditEntry,
  conflict,
  loadIntent,
  notFound,
  paymentsEvent,
  queueRefund,
  toView,
} from "./shared.ts";

import type { PaymentsDeps } from "../port.ts";
import type { IntentView, TerminalIntent } from "../schemas.ts";
import type { Ctx, RefundReason } from "./shared.ts";
import type { TxHandle } from "@wise-biz/db";

/** A signed, active POS terminal (device auth), or the sales command it synced. */
export interface TerminalPayCtx {
  readonly tenantId: string;
  readonly terminalId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

export const deviceCtx = (t: TerminalPayCtx): Ctx => ({
  tenantId: t.tenantId,
  requestId: t.requestId,
  now: t.now,
  ids: t.ids,
  actor: { type: "device", id: t.terminalId },
});

/**
 * Phase 1 of a terminal QR tender: record the intent under the terminal's own id. A retry with the same id and body
 * replays (created=false); another terminal's id is 404; a changed amount or currency is 409. The caller attaches
 * at the gateway after commit (attachGateway).
 */
export async function createTerminalIntent(
  tx: TxHandle,
  t: TerminalPayCtx,
  input: TerminalIntent,
  deps: PaymentsDeps,
): Promise<{ created: boolean }> {
  const gw = deps.gateway;
  if (gw === undefined) throw conflict("payments are not configured");
  if (!gw.capabilities.methods.includes("qr"))
    throw conflict("payment method is not supported by the gateway");
  const caps = gw.capabilities.currencies;
  if (!caps.includes("*") && !caps.includes(input.currency))
    throw conflict("currency is not supported by the gateway");

  const existing = await loadIntent(tx, t.tenantId, input.id);
  if (existing !== undefined) {
    if (existing.terminal_id !== t.terminalId) throw notFound();
    if (Number(existing.amount_minor) !== input.amountMinor || existing.currency !== input.currency)
      throw conflict("intent id was used for another amount");
    return { created: false };
  }
  const ctx = deviceCtx(t);
  const row = await insertIntent(tx, ctx, deps, {
    id: input.id,
    terminalId: t.terminalId,
    orderId: null,
    amountMinor: input.amountMinor,
    currency: input.currency,
    method: "qr",
    provider: gw.provider,
  });
  await appendAudit(tx, [row.audit]);
  await appendOutbox(tx, [row.event]);
  return { created: true };
}

/** The terminal's own intent; any other id (another terminal's, an order's, absent) is 404. */
export async function terminalIntent(
  tx: TxHandle,
  t: Pick<TerminalPayCtx, "tenantId" | "terminalId">,
  id: string,
): Promise<IntentView> {
  const r = await loadIntent(tx, t.tenantId, id);
  if (r?.terminal_id !== t.terminalId) throw notFound();
  return toView(r);
}

/** The gateway reference to cancel first (outside any tx), when the terminal's intent is still open there. */
export async function terminalCancelTarget(
  tx: TxHandle,
  t: Pick<TerminalPayCtx, "tenantId" | "terminalId">,
  id: string,
): Promise<string | undefined> {
  const r = await loadIntent(tx, t.tenantId, id);
  if (r?.terminal_id !== t.terminalId) throw notFound();
  return isOpen(r.state) ? (r.provider_ref ?? undefined) : undefined;
}

/**
 * Cancels the terminal's intent when still open. Never 409: a capture that won the race comes back as `succeeded`
 * and the cashier keeps it (the sale claims it).
 */
export async function cancelTerminalIntent(
  tx: TxHandle,
  t: TerminalPayCtx,
  id: string,
): Promise<IntentView> {
  await terminalIntent(tx, t, id);
  const done = await cancelOpenIntent(tx, deviceCtx(t), id);
  if (done !== undefined) {
    await appendAudit(tx, [done.audit]);
    await appendOutbox(tx, [done.event]);
    return toView(done.row);
  }
  return terminalIntent(tx, t, id);
}

/**
 * Inside the synced sale's tx: bind a captured terminal intent to the sale. False when the intent is not this
 * terminal's, not captured for exactly this amount and currency, partly refunded, or claimed by another sale.
 * Idempotent for the same sale. Closes the intent's open unclaimed_capture issue.
 */
export async function claimSaleTender(
  tx: TxHandle,
  t: TerminalPayCtx,
  req: { intentId: string; saleId: string; amountMinor: number; currency: string },
): Promise<boolean> {
  // RETURNING old (Postgres 18): a replay for the same sale matches but must not log or emit again.
  const u = await tx.query<{ prev: string | null }>(
    `update payments.intents set sale_id = $4, version = version + 1, updated_at = $7
      where tenant_id = $1 and id = $2 and terminal_id = $3 and state = 'succeeded' and captured_minor = $5
        and currency = $6 and refunded_minor = 0 and (sale_id is null or sale_id = $4)
      returning old.sale_id as prev`,
    [t.tenantId, req.intentId, t.terminalId, req.saleId, req.amountMinor, req.currency, t.now],
  );
  if (u.rowCount !== 1) return false;
  if (u.rows[0]?.prev != null) return true;
  const ctx = deviceCtx(t);
  const closed = await tx.query<{ id: string }>(
    `update payments.recon_issues set status = 'resolved', note = 'claimed by a sale', resolved_by = $3,
       resolved_at = $4, updated_at = $4, version = version + 1
      where tenant_id = $1 and kind = 'unclaimed_capture' and subject_id = $2 and status = 'open'
      returning id`,
    [t.tenantId, req.intentId, t.terminalId, t.now],
  );
  const { intentId, saleId, amountMinor, currency } = req;
  await appendAudit(tx, [
    auditEntry(ctx, "payments.intent.claimed", "payments.intent", intentId, {
      saleId,
      amountMinor,
    }),
  ]);
  await appendOutbox(tx, [
    paymentsEvent(IntentClaimedV1, ctx, intentId, { intentId, saleId, amountMinor, currency }),
    ...closed.rows.map((r) =>
      paymentsEvent(ReconIssueResolvedV1, ctx, r.id, {
        issueId: r.id,
        kind: "unclaimed_capture",
        intentId,
      }),
    ),
  ]);
  return true;
}

/**
 * Inside a void or return tx: queue gateway refunds for up to `amountMinor` (default: all) of the sale's claimed
 * captures, newest first, optionally one intent only. Returns the amount queued; the caller flags any shortfall.
 * Index: intents_sale_idx (tenant_id, sale_id).
 */
export async function refundSaleCaptures(
  tx: TxHandle,
  t: TerminalPayCtx,
  req: {
    saleId: string;
    currency: string;
    reason: Extract<RefundReason, "sale_voided" | "sale_returned">;
    intentId?: string;
    amountMinor?: number;
  },
): Promise<number> {
  if (req.amountMinor !== undefined && req.amountMinor <= 0) return 0;
  const rows = await tx.query<{ id: string; currency: string; left: string }>(
    `select id, currency, (captured_minor - refunded_minor)::text as left from payments.intents
      where tenant_id = $1 and sale_id = $2 and currency = $3 and state = 'succeeded'
        and captured_minor > refunded_minor and ($4::uuid is null or id = $4)
      order by id desc for update`,
    [t.tenantId, req.saleId, req.currency, req.intentId ?? null],
  );
  const ctx = deviceCtx(t);
  let rest = req.amountMinor ?? Number.MAX_SAFE_INTEGER;
  let total = 0;
  const queued: Awaited<ReturnType<typeof queueRefund>>[] = [];
  for (const r of rows.rows) {
    if (rest === 0) break;
    const amount = Math.min(rest, Number(r.left));
    queued.push(await queueRefund(tx, ctx, r, amount, req.reason, true));
    rest -= amount;
    total += amount;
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
  return total;
}
