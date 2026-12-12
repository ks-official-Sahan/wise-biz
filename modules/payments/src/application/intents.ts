import { appendAudit, withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";

import { isOpen } from "../domain.ts";
import { IntentCanceledV1, IntentCreatedV1 } from "../events.ts";
import { DEFAULT_INTENT_TTL_MS } from "../port.ts";

import {
  INTENT_COLS,
  addEvent,
  auditEntry,
  conflict,
  loadIntent,
  notFound,
  paymentsEvent,
  queueRefund,
  toView,
} from "./shared.ts";

import type { PaymentsDeps } from "../port.ts";
import type { CreateIntent, IntentListQueryT, IntentView, RefundBody } from "../schemas.ts";
import type { Ctx, IntentRow } from "./shared.ts";
import type { AuditEntry, OutboxEvent, TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { GatewayMethod } from "@wise-biz/payments-adapters/gateway";
import type pg from "pg";

export const toCtx = (c: CommandContext): Ctx => ({
  tenantId: c.tenant.tenantId,
  requestId: c.requestId,
  now: c.now,
  ids: c.ids,
  actor: { type: "user", id: c.userId },
});

const tenantOf = (ctx: Ctx) => ({
  tenantId: ctx.tenantId,
  // A device is not a user: app.user_id stays empty for terminal calls.
  ...(ctx.actor.type === "user" ? { userId: ctx.actor.id } : {}),
  requestId: ctx.requestId,
});

/** Phase 1 (inside runCommand's tx): record the intent as `created`. No network call. */
export async function createIntentCommand(
  tx: TxHandle,
  c: CommandContext,
  input: CreateIntent,
  deps: PaymentsDeps,
): Promise<CommandResult> {
  const gw = deps.gateway;
  if (gw === undefined) throw conflict("payments are not configured");
  const ctx = toCtx(c);
  if (!gw.capabilities.methods.includes(input.method))
    throw conflict("payment method is not supported by the gateway");

  let amountMinor: number;
  let currency: string;
  if (input.orderId !== undefined) {
    const due = await deps.orders.balanceDue(tx, ctx.tenantId, input.orderId);
    if (due === null) throw notFound();
    if (!due.open || due.dueMinor <= 0) throw conflict("order is not open for payment");
    if (input.currency !== undefined && input.currency !== due.currency)
      throw conflict("currency differs from the order");
    amountMinor = input.amountMinor ?? due.dueMinor;
    if (amountMinor > due.dueMinor) throw conflict("amount exceeds the balance due");
    currency = due.currency;
  } else {
    if (input.amountMinor === undefined || input.currency === undefined)
      throw new DomainError("VALIDATION_FAILED", "invalid request", {
        fieldErrors: [
          { path: "amountMinor", message: "amountMinor and currency are required without orderId" },
        ],
      });
    amountMinor = input.amountMinor;
    currency = input.currency;
  }
  const caps = gw.capabilities.currencies;
  if (!caps.includes("*") && !caps.includes(currency))
    throw conflict("currency is not supported by the gateway");

  const row = await insertIntent(tx, ctx, deps, {
    orderId: input.orderId ?? null,
    amountMinor,
    currency,
    method: input.method,
    provider: gw.provider,
  });
  return { status: 201, body: { id: row.id }, audit: [row.audit], events: [row.event] };
}

/** Inserts a `created` intent with its first event row; the caller persists the audit entry and the outbox event. */
export async function insertIntent(
  tx: TxHandle,
  ctx: Ctx,
  deps: PaymentsDeps,
  input: {
    orderId: string | null;
    amountMinor: number;
    currency: string;
    method: GatewayMethod;
    provider: string;
    /** A terminal's own UUIDv7 (it retries with it); otherwise a fresh one. */
    id?: string;
    terminalId?: string;
  },
): Promise<{ id: string; audit: AuditEntry; event: OutboxEvent }> {
  const { orderId, amountMinor, currency, method, provider } = input;
  const id = input.id ?? ctx.ids.uuidv7();
  const expiresAt = new Date(ctx.now.getTime() + (deps.intentTtlMs ?? DEFAULT_INTENT_TTL_MS));
  const ins = await tx.query(
    `insert into payments.intents (tenant_id, id, order_id, amount_minor, currency, method, provider, state,
       expires_at, created_by, created_at, updated_at, terminal_id)
     values ($1, $2, $3, $4, $5, $6, $7, 'created', $8, $9, $10, $10, $11)
     on conflict (tenant_id, id) do nothing`,
    [
      ctx.tenantId,
      id,
      orderId,
      amountMinor,
      currency,
      method,
      provider,
      expiresAt,
      ctx.actor.id,
      ctx.now,
      input.terminalId ?? null,
    ],
  );
  // Only a client-chosen id can collide: a concurrent create of the same intent committed first.
  if (ins.rowCount === 0) throw conflict("intent is being created");
  await addEvent(tx, ctx, id, "created", amountMinor, { currency });
  return {
    id,
    audit: auditEntry(ctx, "payments.intent.created", "payments.intent", id, {
      amountMinor,
      currency,
      method,
    }),
    event: paymentsEvent(IntentCreatedV1, ctx, id, {
      intentId: id,
      orderId,
      amountMinor,
      currency,
      method,
      state: "created",
    }),
  };
}

/**
 * Phase 2 (after commit): open the payment at the gateway, then record the reference. Idempotent: the gateway dedupes
 * on the intent id, and the guarded UPDATE only attaches once. Returns the fresh view.
 */
export async function attachGateway(
  pool: pg.Pool,
  deps: PaymentsDeps,
  ctx: Ctx,
  intentId: string,
  log: { error(o: object, m?: string): void },
  /** Where the hosted page sends the payer back (storefront); never taken from a client. */
  returnUrl?: string,
): Promise<IntentView | undefined> {
  const gw = deps.gateway;
  const row = await withTenantTx(pool, tenantOf(ctx), (tx) =>
    loadIntent(tx, ctx.tenantId, intentId),
  );
  if (row === undefined) return undefined;
  if (gw === undefined || row.provider_ref !== null || row.state !== "created") return toView(row);
  let created;
  try {
    created = await gw.createIntent({
      intentId,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
      method: row.method,
      expiresAt: row.expires_at,
      idempotencyKey: intentId,
      ...(returnUrl === undefined ? {} : { returnUrl }),
    });
  } catch (err) {
    // Stays `created`; a retry with the same Idempotency-Key attaches it.
    log.error(
      {
        tenant_id: ctx.tenantId,
        intent_id: intentId,
        // Name only: an adapter's message may echo provider response details.
        error: err instanceof Error ? err.name : "unknown",
      },
      "payments: gateway create failed",
    );
    return toView(row);
  }
  const attached = await withTenantTx(pool, tenantOf(ctx), async (tx) => {
    const u = await tx.query(
      `update payments.intents set provider_ref = $3, redirect_url = $4, qr_payload = $5, state = 'pending',
         version = version + 1, updated_at = $6
        where tenant_id = $1 and id = $2 and provider_ref is null and state = 'created'`,
      [
        ctx.tenantId,
        intentId,
        created.providerRef,
        created.redirectUrl ?? null,
        created.qrPayload ?? null,
        ctx.now,
      ],
    );
    if (u.rowCount === 1) {
      await addEvent(tx, ctx, intentId, "pending", null);
      await appendAudit(tx, [
        auditEntry(ctx, "payments.intent.attached", "payments.intent", intentId, {
          state: "pending",
        }),
      ]);
    }
    return { ok: u.rowCount === 1, view: await loadIntent(tx, ctx.tenantId, intentId) };
  });
  if (!attached.ok) {
    // Lost a race with cancel/expiry: the gateway payment must not stay open.
    if (attached.view?.provider_ref === null)
      await gw.cancel(created.providerRef).catch(() => undefined);
  }
  return attached.view === undefined ? undefined : toView(attached.view);
}

export async function getIntent(tx: TxHandle, tenantId: string, id: string): Promise<IntentView> {
  const r = await loadIntent(tx, tenantId, id);
  if (r === undefined) throw notFound();
  return toView(r);
}

export const decodeCursor = (s: string): string => {
  const id = Buffer.from(s, "base64url").toString("utf8");
  if (!/^[0-9a-f-]{36}$/.test(id)) throw notFound();
  return id;
};

/** Keyset page by id. Index: intents_order_idx (with orderId) or intents_pkey (tenant_id, id). */
export async function listIntents(
  tx: TxHandle,
  tenantId: string,
  q: IntentListQueryT,
): Promise<{ items: IntentView[]; nextCursor: string | null }> {
  const r = await tx.query<IntentRow>(
    `select ${INTENT_COLS} from payments.intents
      where tenant_id = $1 and ($2::uuid is null or order_id = $2) and ($3::text is null or state = $3)
        and ($4::uuid is null or id > $4)
      order by id limit $5`,
    [
      tenantId,
      q.orderId ?? null,
      q.state ?? null,
      q.after === undefined ? null : decodeCursor(q.after),
      q.limit + 1,
    ],
  );
  const items = r.rows.slice(0, q.limit).map(toView);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      r.rows.length > q.limit && last !== undefined
        ? Buffer.from(last.id, "utf8").toString("base64url")
        : null,
  };
}

/** Provider ref of an open intent, for the cancel pre-step (the gateway call runs outside any tx). Undefined: nothing to cancel there; the command then answers (404, 409 or replay). */
export async function cancelTarget(
  tx: TxHandle,
  tenantId: string,
  id: string,
): Promise<string | undefined> {
  const r = await loadIntent(tx, tenantId, id);
  return r !== undefined && isOpen(r.state) ? (r.provider_ref ?? undefined) : undefined;
}

export async function cancelIntentCommand(
  tx: TxHandle,
  c: CommandContext,
  id: string,
): Promise<CommandResult> {
  const ctx = toCtx(c);
  const done = await cancelOpenIntent(tx, ctx, id);
  if (done === undefined) {
    if ((await loadIntent(tx, ctx.tenantId, id)) === undefined) throw notFound();
    throw conflict("intent can no longer be canceled");
  }
  return { status: 200, body: toView(done.row), audit: [done.audit], events: [done.event] };
}

/** Cancels an open intent (guarded UPDATE). Undefined when it is not open (or absent): nothing was written. */
export async function cancelOpenIntent(
  tx: TxHandle,
  ctx: Ctx,
  id: string,
): Promise<{ row: IntentRow; audit: AuditEntry; event: OutboxEvent } | undefined> {
  const u = await tx.query<IntentRow>(
    `update payments.intents set state = 'canceled', failure_code = 'canceled', version = version + 1, updated_at = $3
      where tenant_id = $1 and id = $2 and state in ('created', 'pending')
      returning ${INTENT_COLS}`,
    [ctx.tenantId, id, ctx.now],
  );
  const row = u.rows[0];
  if (row === undefined) return undefined;
  await addEvent(tx, ctx, id, "canceled", null, { failureCode: "canceled" });
  return {
    row,
    audit: auditEntry(ctx, "payments.intent.canceled", "payments.intent", id, {
      state: "canceled",
    }),
    event: paymentsEvent(IntentCanceledV1, ctx, id, {
      intentId: id,
      orderId: row.order_id,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
      failureCode: "canceled",
      state: "canceled",
    }),
  };
}

export async function manualRefundCommand(
  tx: TxHandle,
  c: CommandContext,
  id: string,
  input: RefundBody,
  deps: PaymentsDeps,
): Promise<CommandResult> {
  const gw = deps.gateway;
  if (gw === undefined) throw conflict("payments are not configured");
  const ctx = toCtx(c);
  const row = await loadIntent(tx, ctx.tenantId, id, true);
  if (row === undefined) throw notFound();
  if (row.order_id !== null) throw conflict("refund this through the order");
  if (row.sale_id !== null) throw conflict("refund this through the sale (void or return)");
  const captured = Number(row.captured_minor);
  const refunded = Number(row.refunded_minor);
  if (!gw.capabilities.refunds) throw conflict("gateway does not support refunds");
  if (input.amountMinor > captured - refunded)
    throw conflict("refund exceeds the refundable amount");
  if (!gw.capabilities.partialRefunds && input.amountMinor !== captured)
    throw conflict("gateway supports full refunds only");
  const q = await queueRefund(tx, ctx, row, input.amountMinor, "manual", true);
  return {
    status: 201,
    body: {
      id: q.id,
      intentId: id,
      amountMinor: input.amountMinor,
      reason: "manual",
      state: "pending",
    },
    audit: [q.audit],
    events: [q.event],
  };
}
