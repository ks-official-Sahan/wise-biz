import { appendAudit, appendOutbox } from "@wise-biz/db";

import { ReconIssueResolvedV1, RefundFailedV1, RefundSucceededV1 } from "../events.ts";

import { addEvent, auditEntry, paymentsEvent } from "./shared.ts";

import type { Ctx } from "./shared.ts";
import type { TxHandle } from "@wise-biz/db";

export interface PendingRefund {
  readonly id: string;
  readonly intentId: string;
  readonly amountMinor: number;
  readonly currency: string;
}

/**
 * Finishes a `pending` refund as succeeded or failed: row, intent reservation (failed gives it back), payment event,
 * audit and outbox, all in the caller's tx. The caller holds the intent's row lock. Guarded on `state = 'pending'`,
 * so a refund someone else finished is a no-op (returns false). Shared by the refund worker and reconciliation.
 */
export async function finishRefund(
  tx: TxHandle,
  ctx: Ctx,
  r: PendingRefund,
  final: "succeeded" | "failed",
  refundRef: string | null,
): Promise<boolean> {
  const u = await tx.query(
    `update payments.refunds set state = $3, refund_ref = coalesce($4, refund_ref), attempts = attempts + 1, updated_at = $5
      where tenant_id = $1 and id = $2 and state = 'pending'`,
    [ctx.tenantId, r.id, final, refundRef, ctx.now],
  );
  if (u.rowCount !== 1) return false;
  if (final === "failed") {
    await tx.query(
      `update payments.intents set refunded_minor = refunded_minor - $3, version = version + 1, updated_at = $4
        where tenant_id = $1 and id = $2`,
      [ctx.tenantId, r.intentId, r.amountMinor, ctx.now],
    );
  }
  await addEvent(
    tx,
    ctx,
    r.intentId,
    final === "succeeded" ? "refund_succeeded" : "refund_failed",
    r.amountMinor,
    { refundId: r.id, currency: r.currency },
  );
  await appendAudit(tx, [
    auditEntry(ctx, `payments.refund.${final}`, "payments.refund", r.id, {
      intentId: r.intentId,
      amountMinor: r.amountMinor,
      state: final,
    }),
  ]);
  await appendOutbox(tx, [
    paymentsEvent(final === "succeeded" ? RefundSucceededV1 : RefundFailedV1, ctx, r.intentId, {
      refundId: r.id,
      intentId: r.intentId,
      amountMinor: r.amountMinor,
      currency: r.currency,
    }),
  ]);
  // A refund that finishes after it was flagged stuck closes its issue (worker, webhook or reconciliation).
  const closed = await tx.query<{ id: string }>(
    `update payments.recon_issues set status = 'resolved', note = $3, resolved_at = $4, updated_at = $4,
       version = version + 1
      where tenant_id = $1 and kind = 'refund_stuck' and subject_id = $2 and status = 'open'
      returning id`,
    [ctx.tenantId, r.id, `refund ${final}`, ctx.now],
  );
  for (const c of closed.rows) {
    await appendAudit(tx, [
      auditEntry(ctx, "payments.recon_issue.resolved", "payments.recon_issue", c.id, {
        kind: "refund_stuck",
        refundId: r.id,
        state: final,
      }),
    ]);
    await appendOutbox(tx, [
      paymentsEvent(ReconIssueResolvedV1, ctx, c.id, {
        issueId: c.id,
        kind: "refund_stuck",
        intentId: r.intentId,
      }),
    ]);
  }
  return true;
}
