import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";

import { SYSTEM_ACTOR, addEvent, auditEntry, paymentsEvent } from "./application/shared.ts";
import { IntentCanceledV1, RefundFailedV1, RefundSucceededV1 } from "./events.ts";

import type { Ctx } from "./application/shared.ts";
import type { GatewayAdapter } from "@wise-biz/payments-adapters/gateway";
import type pg from "pg";

export interface JobDeps {
  /** wb_worker pool: scans across tenants; writes run tenant-scoped (column grants in the migration). */
  readonly pool: pg.Pool;
  readonly gateway: GatewayAdapter;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  /** Failure log by ids only. Defaults to one JSON line on stderr. */
  readonly logger?: { error(obj: object, msg?: string): void };
}

const BATCH = 200;
export const MAX_REFUND_ATTEMPTS = 10;

const defaultLogger = {
  error: (obj: object, msg?: string) =>
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`),
};

const ctxFor = (d: JobDeps, tenantId: string, job: string): Ctx => ({
  tenantId,
  requestId: `job-${job}`,
  now: d.now(),
  ids: d.ids,
  actor: { type: "system", id: SYSTEM_ACTOR },
});
const tenantOf = (ctx: Ctx) => ({ tenantId: ctx.tenantId, requestId: ctx.requestId });
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Index: intents_expiry_idx (partial, by deadline). Exported so the plan test checks the real text. */
export const EXPIRY_SCAN_SQL = `select tenant_id, id, provider_ref from payments.intents
  where state in ('created', 'pending') and expires_at < $1 and not (id = any($3::uuid[]))
  order by expires_at limit $2`;

/** Index: refunds_pending_idx (partial, by created_at). */
export const REFUND_SCAN_SQL = `select tenant_id, id, intent_id, amount_minor::text as amount_minor, currency, attempts
  from payments.refunds where state = 'pending' and attempts < $3 and not (id = any($2::uuid[]))
  order by created_at limit $1`;

/**
 * Cancels intents past `expires_at` at the gateway, then marks them canceled (guarded, failure_code 'expired').
 * A late success after this is a late_capture (refunded by the webhook path). Returns how many it canceled.
 */
export async function runExpiry(deps: JobDeps): Promise<number> {
  const log = deps.logger ?? defaultLogger;
  const skip: string[] = [];
  let done = 0;
  for (;;) {
    const due = await deps.pool.query<{
      tenant_id: string;
      id: string;
      provider_ref: string | null;
    }>(EXPIRY_SCAN_SQL, [deps.now(), BATCH, skip]);
    for (const { tenant_id: tenantId, id, provider_ref: ref } of due.rows) {
      try {
        if (ref !== null) await deps.gateway.cancel(ref);
        const ctx = ctxFor(deps, tenantId, "expiry");
        done += await withTenantTx(deps.pool, tenantOf(ctx), async (tx) => {
          const u = await tx.query<{
            order_id: string | null;
            amount_minor: string;
            currency: string;
          }>(
            `update payments.intents set state = 'canceled', failure_code = 'expired', version = version + 1, updated_at = $3
              where tenant_id = $1 and id = $2 and state in ('created', 'pending') and expires_at < $3
              returning order_id, amount_minor::text as amount_minor, currency`,
            [tenantId, id, ctx.now],
          );
          const r = u.rows[0];
          if (r === undefined) return 0;
          await addEvent(tx, ctx, id, "canceled", null, { failureCode: "expired" });
          await appendAudit(tx, [
            auditEntry(ctx, "payments.intent.expired", "payments.intent", id, {
              state: "canceled",
            }),
          ]);
          await appendOutbox(tx, [
            paymentsEvent(IntentCanceledV1, ctx, id, {
              intentId: id,
              orderId: r.order_id,
              amountMinor: Number(r.amount_minor),
              currency: r.currency,
              failureCode: "expired",
              state: "canceled",
            }),
          ]);
          return 1;
        });
      } catch (err) {
        skip.push(id);
        log.error(
          { job: "payments-expiry", tenant_id: tenantId, intent_id: id, error: msg(err) },
          "payments expiry: failed",
        );
      }
    }
    if (due.rows.length < BATCH) break;
  }
  return done;
}

interface RefundRow {
  tenant_id: string;
  id: string;
  intent_id: string;
  amount_minor: string;
  currency: string;
  attempts: number;
}

/**
 * Sends queued refunds to the gateway (idempotency key = refund id), outside any tx, then records the outcome.
 * A failed refund gives its amount back to the intent under the row lock. After 10 failed attempts it stays pending.
 */
export async function runRefunds(deps: JobDeps): Promise<number> {
  const log = deps.logger ?? defaultLogger;
  const skip: string[] = [];
  let done = 0;
  for (;;) {
    const due = await deps.pool.query<RefundRow>(REFUND_SCAN_SQL, [
      BATCH,
      skip,
      MAX_REFUND_ATTEMPTS,
    ]);
    // One read tx per tenant for the provider refs of all its refunds (index: intents_pkey).
    const byTenant = new Map<string, RefundRow[]>();
    for (const r of due.rows) byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), r]);
    for (const [tenantId, rows] of byTenant) {
      const refs = new Map<string, string | null>();
      try {
        const ctx = ctxFor(deps, tenantId, "refunds");
        const res = await withTenantTx(deps.pool, tenantOf(ctx), (tx) =>
          tx.query<{ id: string; provider_ref: string | null }>(
            `select id, provider_ref from payments.intents where tenant_id = $1 and id = any($2::uuid[])`,
            [tenantId, rows.map((r) => r.intent_id)],
          ),
        );
        for (const i of res.rows) refs.set(i.id, i.provider_ref);
      } catch (err) {
        for (const r of rows) skip.push(r.id);
        log.error(
          { job: "payments-refunds", tenant_id: tenantId, error: msg(err) },
          "payments refunds: read failed",
        );
        continue;
      }
      for (const r of rows) {
        try {
          done += await processRefund(deps, r, refs.get(r.intent_id) ?? null, log);
        } catch (err) {
          skip.push(r.id);
          log.error(
            { job: "payments-refunds", tenant_id: tenantId, refund_id: r.id, error: msg(err) },
            "payments refunds: write failed",
          );
        }
      }
    }
    if (due.rows.length < BATCH) break;
  }
  return done;
}

async function processRefund(
  deps: JobDeps,
  r: RefundRow,
  providerRef: string | null,
  log: { error(obj: object, msg?: string): void },
): Promise<number> {
  const amountMinor = Number(r.amount_minor);
  let outcome: "succeeded" | "failed" | "retry" = "retry";
  let refundRef: string | null = null;
  if (providerRef !== null) {
    try {
      const res = await deps.gateway.refund({
        providerRef,
        amountMinor,
        currency: r.currency,
        idempotencyKey: r.id,
      });
      if (res.state !== "pending") outcome = res.state;
      refundRef = res.refundRef;
    } catch (err) {
      log.error(
        { job: "payments-refunds", tenant_id: r.tenant_id, refund_id: r.id, error: msg(err) },
        "payments refunds: gateway call failed",
      );
    }
  } else outcome = "failed";

  const ctx = ctxFor(deps, r.tenant_id, "refunds");
  return withTenantTx(deps.pool, tenantOf(ctx), async (tx) => {
    // Lock order matches the manual refund command: intent row first, then the refund row.
    await tx.query(`select 1 from payments.intents where tenant_id = $1 and id = $2 for update`, [
      r.tenant_id,
      r.intent_id,
    ]);
    const cur = await tx.query<{ attempts: number }>(
      `select attempts from payments.refunds where tenant_id = $1 and id = $2 and state = 'pending' for update`,
      [r.tenant_id, r.id],
    );
    const attempts = cur.rows[0]?.attempts;
    if (attempts === undefined) return 0; // someone else finished it
    // Never fail a refund the gateway may still hold: after the cap it stays `pending` with the amount reserved,
    // off the scan, for reconciliation (P2-08d). Releasing it could refund the same money twice.
    const final = outcome === "retry" ? null : outcome;
    const body = { refundId: r.id, intentId: r.intent_id, amountMinor, currency: r.currency };
    if (final === null) {
      await tx.query(
        `update payments.refunds set attempts = attempts + 1, updated_at = $3 where tenant_id = $1 and id = $2 and state = 'pending'`,
        [r.tenant_id, r.id, ctx.now],
      );
      if (attempts + 1 >= MAX_REFUND_ATTEMPTS)
        log.error(
          { job: "payments-refunds", tenant_id: r.tenant_id, refund_id: r.id },
          "payments refunds: retries exhausted, left pending for reconciliation",
        );
      return 0;
    }
    await tx.query(
      `update payments.refunds set state = $3, refund_ref = $4, attempts = attempts + 1, updated_at = $5
        where tenant_id = $1 and id = $2 and state = 'pending'`,
      [r.tenant_id, r.id, final, refundRef, ctx.now],
    );
    if (final === "failed") {
      await tx.query(
        `update payments.intents set refunded_minor = refunded_minor - $3, version = version + 1, updated_at = $4
          where tenant_id = $1 and id = $2`,
        [r.tenant_id, r.intent_id, amountMinor, ctx.now],
      );
    }
    await addEvent(
      tx,
      ctx,
      r.intent_id,
      final === "succeeded" ? "refund_succeeded" : "refund_failed",
      amountMinor,
      {
        refundId: r.id,
        currency: r.currency,
      },
    );
    await appendAudit(tx, [
      auditEntry(ctx, `payments.refund.${final}`, "payments.refund", r.id, {
        intentId: r.intent_id,
        amountMinor,
        state: final,
      }),
    ]);
    await appendOutbox(tx, [
      paymentsEvent(
        final === "succeeded" ? RefundSucceededV1 : RefundFailedV1,
        ctx,
        r.intent_id,
        body,
      ),
    ]);
    return 1;
  });
}
