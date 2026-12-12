import { DomainError } from "@wise-biz/errors";

import { PAYMENTS_TOPIC, RefundRequestedV1 as RefundRequested } from "../events.ts";

import type { IntentState } from "../domain.ts";
import type { IntentView } from "../schemas.ts";
import type { AuditEntry, OutboxEvent, TxHandle } from "@wise-biz/db";

/** The actor on audit rows the webhook and the sweeps write. A fixed UUIDv7 so tenants can recognise "the system". */
export const SYSTEM_ACTOR = "00000000-0000-7000-8000-000000000002";

export interface Ctx {
  readonly tenantId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
  /** A device actor is the terminal (P2-08b-3 QR tender); its id is the device id. */
  readonly actor: { readonly type: "user" | "system" | "device"; readonly id: string };
}

export const notFound = (): DomainError => new DomainError("NOT_FOUND", "Not found");
export const conflict = (message: string): DomainError => new DomainError("CONFLICT", message);

/** Outbox envelope, same shape as every module's events. */
export function paymentsEvent(
  def: { type: string; version: number; parse(v: unknown): { id: string } },
  ctx: Ctx,
  subject: string,
  data: unknown,
): OutboxEvent {
  const e = def.parse({
    id: ctx.ids.uuidv7(),
    type: def.type,
    version: def.version,
    source: "api/payments",
    tenantId: ctx.tenantId,
    subject,
    time: ctx.now.toISOString(),
    correlationId: ctx.requestId,
    actor: ctx.actor,
    data,
  });
  return {
    id: e.id,
    topic: PAYMENTS_TOPIC,
    key: ctx.tenantId,
    type: def.type,
    version: def.version,
    payload: e,
  };
}

export const auditEntry = (
  ctx: Ctx,
  action: string,
  entity: string,
  entityId: string,
  after: unknown,
): AuditEntry => ({
  actorType: ctx.actor.type,
  actorId: ctx.actor.id,
  action,
  entity,
  entityId,
  after,
  requestId: ctx.requestId,
  ...(ctx.actor.type === "device" ? { deviceId: ctx.actor.id } : {}),
});

export type EventKind =
  | "created"
  | "pending"
  | "succeeded"
  | "failed"
  | "canceled"
  | "late_capture"
  | "mismatch"
  | "refund_requested"
  | "refund_succeeded"
  | "refund_failed";

/** Only these keys may reach `payments.events.detail`: never a raw gateway payload. */
const DETAIL_KEYS = new Set(["failureCode", "reason", "refundId", "currency", "attempts"]);

export async function addEvent(
  tx: TxHandle,
  ctx: Ctx,
  intentId: string,
  kind: EventKind,
  amountMinor: number | null,
  detail: Record<string, string | number | null> = {},
): Promise<void> {
  const safe = Object.fromEntries(Object.entries(detail).filter(([k]) => DETAIL_KEYS.has(k)));
  await tx.query(
    `insert into payments.events (tenant_id, id, intent_id, kind, amount_minor, detail, at)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [ctx.tenantId, ctx.ids.uuidv7(), intentId, kind, amountMinor, JSON.stringify(safe), ctx.now],
  );
}

export interface IntentRow {
  id: string;
  order_id: string | null;
  terminal_id: string | null;
  sale_id: string | null;
  amount_minor: string;
  currency: string;
  method: "card_online" | "qr";
  provider: string;
  provider_ref: string | null;
  state: IntentState;
  captured_minor: string;
  refunded_minor: string;
  redirect_url: string | null;
  qr_payload: string | null;
  card_brand: string | null;
  card_last4: string | null;
  failure_code: string | null;
  expires_at: Date;
  created_at: Date;
}

export const INTENT_COLS = `id, order_id, terminal_id, sale_id, amount_minor::text as amount_minor, currency, method, provider, provider_ref,
  state, captured_minor::text as captured_minor, refunded_minor::text as refunded_minor, redirect_url, qr_payload,
  card_brand, card_last4, failure_code, expires_at, created_at`;

export const toView = (r: IntentRow): IntentView => ({
  id: r.id,
  orderId: r.order_id,
  state: r.state,
  method: r.method,
  amountMinor: Number(r.amount_minor),
  currency: r.currency,
  capturedMinor: Number(r.captured_minor),
  refundedMinor: Number(r.refunded_minor),
  redirectUrl: r.redirect_url,
  qrPayload: r.qr_payload,
  cardBrand: r.card_brand,
  cardLast4: r.card_last4,
  failureCode: r.failure_code,
  expiresAt: r.expires_at.toISOString(),
  createdAt: r.created_at.toISOString(),
});

/** Index: intents_pkey (tenant_id, id). `lock` takes the row lock that serialises the state and refund projections. */
export async function loadIntent(
  tx: TxHandle,
  tenantId: string,
  id: string,
  lock = false,
): Promise<IntentRow | undefined> {
  const r = await tx.query<IntentRow>(
    `select ${INTENT_COLS} from payments.intents where tenant_id = $1 and id = $2${lock ? " for update" : ""}`,
    [tenantId, id],
  );
  return r.rows[0];
}

export type RefundReason =
  "manual" | "late_capture" | "mismatch" | "order_closed" | "sale_voided" | "sale_returned";

/** Queues a refund and reserves its amount on the intent. The caller holds the intent's row lock (or just guarded it). */
export async function queueRefund(
  tx: TxHandle,
  ctx: Ctx,
  intent: { id: string; currency: string },
  amountMinor: number,
  reason: RefundReason,
  reserve: boolean,
): Promise<{ id: string; audit: AuditEntry; event: ReturnType<typeof paymentsEvent> }> {
  const id = ctx.ids.uuidv7();
  await tx.query(
    `insert into payments.refunds (tenant_id, id, intent_id, amount_minor, currency, reason, state, attempts, created_by, created_at, updated_at)
     values ($1, $2, $3, $4, $8, $5, 'pending', 0, $6, $7, $7)`,
    [ctx.tenantId, id, intent.id, amountMinor, reason, ctx.actor.id, ctx.now, intent.currency],
  );
  if (reserve) {
    await tx.query(
      `update payments.intents set refunded_minor = refunded_minor + $3, version = version + 1, updated_at = $4
        where tenant_id = $1 and id = $2`,
      [ctx.tenantId, intent.id, amountMinor, ctx.now],
    );
  }
  await addEvent(tx, ctx, intent.id, "refund_requested", amountMinor, { reason, refundId: id });
  return {
    id,
    audit: auditEntry(ctx, "payments.refund.requested", "payments.refund", id, {
      intentId: intent.id,
      amountMinor,
      reason,
    }),
    event: paymentsEvent(RefundRequested, ctx, intent.id, {
      refundId: id,
      intentId: intent.id,
      amountMinor,
      currency: intent.currency,
      reason,
    }),
  };
}
