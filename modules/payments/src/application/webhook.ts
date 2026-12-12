import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";

import { transition } from "../domain.ts";
import { IntentFailedV1, IntentSucceededV1, IntentCanceledV1 } from "../events.ts";

import {
  INTENT_COLS,
  SYSTEM_ACTOR,
  addEvent,
  auditEntry,
  paymentsEvent,
  queueRefund,
} from "./shared.ts";

import type { PaymentsDeps } from "../port.ts";
import type { Ctx, IntentRow } from "./shared.ts";
import type { AuditEntry, OutboxEvent } from "@wise-biz/db";
import type { GatewayEvent } from "@wise-biz/payments-adapters/gateway";
import type pg from "pg";

export interface WebhookEnv {
  readonly pool: pg.Pool;
  readonly deps: PaymentsDeps;
  readonly provider: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
  readonly log: { info(o: object, m?: string): void };
}

const code = (s: string | undefined): string | null => (s === undefined ? null : s.slice(0, 64));

/**
 * Applies one VERIFIED gateway event (ADR 0032 rule 3). The tenant comes from the intent row via the SECURITY DEFINER
 * lookup, never from the body. One tenant tx: dedupe row, row lock, guarded state change, events + audit + outbox.
 */
/** Returns false for a reference we do not know yet (the caller answers 503 so the gateway redelivers). */
export async function applyGatewayEvent(env: WebhookEnv, ev: GatewayEvent): Promise<boolean> {
  const { pool, deps, provider } = env;
  // Index: intents_provider_ref_key (provider, provider_ref); runs outside any tx (function sets a tx-local GUC).
  const t = await pool.query<{ t: string | null }>("select payments.intent_for_ref($1, $2) as t", [
    provider,
    ev.providerRef,
  ]);
  const tenantId = t.rows[0]?.t ?? null;
  if (tenantId === null) {
    // A real gateway may call before attachGateway stored provider_ref; 503 makes it redeliver, never lose a capture.
    env.log.info({ provider, event_id: ev.id }, "payments webhook: unknown reference, retry later");
    return false;
  }
  const ctx: Ctx = {
    tenantId,
    requestId: env.requestId,
    now: env.now,
    ids: env.ids,
    actor: { type: "system", id: SYSTEM_ACTOR },
  };

  await withTenantTx(pool, { tenantId, requestId: env.requestId }, async (tx) => {
    const dedupe = await tx.query(
      `insert into payments.gateway_events (provider, event_id, tenant_id, received_at)
       values ($1, $2, $3, $4) on conflict do nothing`,
      [provider, ev.id, tenantId, ctx.now],
    );
    if (dedupe.rowCount === 0) return;

    // Index: intents_provider_ref_key.
    const found = await tx.query<IntentRow>(
      `select ${INTENT_COLS} from payments.intents
        where tenant_id = $1 and provider = $2 and provider_ref = $3 for update`,
      [tenantId, provider, ev.providerRef],
    );
    const row = found.rows[0];
    if (row === undefined) return;
    const decision = transition(row.state, ev.type);
    if (decision === "ignore") return;

    const audit: AuditEntry[] = [];
    const events: OutboxEvent[] = [];
    const common = {
      intentId: row.id,
      orderId: row.order_id,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
    };
    const intentAudit = (action: string, after: unknown) =>
      audit.push(auditEntry(ctx, action, "payments.intent", row.id, after));
    const refund = async (
      amountMinor: number,
      currency: string,
      reason: "late_capture" | "mismatch" | "order_closed",
      reserve: boolean,
    ) => {
      const q = await queueRefund(tx, ctx, { id: row.id, currency }, amountMinor, reason, reserve);
      audit.push(q.audit);
      events.push(q.event);
    };

    if (decision === "late_capture") {
      // The guard also keeps a second late success of the same intent from queueing a second refund.
      const u = await tx.query(
        `update payments.intents set captured_minor = $3, refunded_minor = $3, captured_at = $4, version = version + 1, updated_at = $4
          where tenant_id = $1 and id = $2 and state in ('canceled', 'failed') and captured_minor = 0`,
        [tenantId, row.id, ev.amountMinor, ctx.now],
      );
      if (u.rowCount !== 1) return;
      await addEvent(tx, ctx, row.id, "late_capture", ev.amountMinor, { currency: ev.currency });
      intentAudit("payments.intent.late_capture", { capturedMinor: ev.amountMinor });
      await refund(ev.amountMinor, ev.currency, "late_capture", false);
    } else if (ev.type === "payment.pending") {
      const u = await tx.query(
        `update payments.intents set state = 'pending', version = version + 1, updated_at = $3
          where tenant_id = $1 and id = $2 and state = 'created'`,
        [tenantId, row.id, ctx.now],
      );
      if (u.rowCount !== 1) return;
      await addEvent(tx, ctx, row.id, "pending", null);
      intentAudit("payments.intent.pending", { state: "pending" });
    } else if (ev.type === "payment.succeeded") {
      const mismatch = ev.amountMinor !== common.amountMinor || ev.currency !== common.currency;
      if (mismatch) {
        const u = await tx.query(
          `update payments.intents set state = 'failed', failure_code = 'mismatch', captured_minor = $3,
             refunded_minor = $3, captured_at = $4, version = version + 1, updated_at = $4
            where tenant_id = $1 and id = $2 and state in ('created', 'pending')`,
          [tenantId, row.id, ev.amountMinor, ctx.now],
        );
        if (u.rowCount !== 1) return;
        await addEvent(tx, ctx, row.id, "mismatch", ev.amountMinor, {
          currency: ev.currency,
          failureCode: "mismatch",
        });
        intentAudit("payments.intent.mismatch", { state: "failed", capturedMinor: ev.amountMinor });
        events.push(
          paymentsEvent(IntentFailedV1, ctx, row.id, {
            ...common,
            failureCode: "mismatch",
            state: "failed",
          }),
        );
        await refund(ev.amountMinor, ev.currency, "mismatch", false);
      } else {
        const last4 =
          ev.card !== undefined && /^[0-9]{4}$/.test(ev.card.last4) ? ev.card.last4 : null;
        const u = await tx.query(
          `update payments.intents set state = 'succeeded', failure_code = null, captured_minor = $3, card_brand = $5,
             card_last4 = $6, auth_code = $7, captured_at = $4, version = version + 1, updated_at = $4
            where tenant_id = $1 and id = $2 and state in ('created', 'pending')`,
          [
            tenantId,
            row.id,
            ev.amountMinor,
            ctx.now,
            ev.card?.brand.slice(0, 32) ?? null,
            last4,
            ev.card?.authCode.slice(0, 32) ?? null,
          ],
        );
        if (u.rowCount !== 1) return;
        await addEvent(tx, ctx, row.id, "succeeded", ev.amountMinor, { currency: ev.currency });
        intentAudit("payments.intent.succeeded", {
          state: "succeeded",
          capturedMinor: ev.amountMinor,
        });
        events.push(
          paymentsEvent(IntentSucceededV1, ctx, row.id, {
            ...common,
            capturedMinor: ev.amountMinor,
            state: "succeeded",
          }),
        );
        if (row.order_id !== null) {
          const r = await deps.orders.recordGatewayPayment(tx, {
            tenantId,
            orderId: row.order_id,
            amountMinor: ev.amountMinor,
            currency: ev.currency,
            method: row.method === "qr" ? "transfer" : "card",
            reference: row.id,
            requestId: env.requestId,
            now: ctx.now,
            ids: ctx.ids,
          });
          if (!r.accepted) await refund(ev.amountMinor, ev.currency, "order_closed", true);
        }
      }
    } else {
      const state = ev.type === "payment.failed" ? "failed" : "canceled";
      const failureCode = code(ev.failureCode);
      const u = await tx.query(
        `update payments.intents set state = $3, failure_code = $5, version = version + 1, updated_at = $4
          where tenant_id = $1 and id = $2 and state in ('created', 'pending')`,
        [tenantId, row.id, state, ctx.now, failureCode],
      );
      if (u.rowCount !== 1) return;
      await addEvent(tx, ctx, row.id, state, null, { failureCode });
      intentAudit(`payments.intent.${state}`, { state, failureCode });
      events.push(
        paymentsEvent(state === "failed" ? IntentFailedV1 : IntentCanceledV1, ctx, row.id, {
          ...common,
          failureCode,
          state,
        }),
      );
    }
    await appendAudit(tx, audit);
    await appendOutbox(tx, events);
  });
  return true;
}
