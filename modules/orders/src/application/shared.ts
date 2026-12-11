import { DomainError } from "@wise-biz/errors";

import { ORDERS_TOPIC } from "../events.ts";

import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type { CommandContext } from "@wise-biz/module-kit";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function notFound(): never {
  throw new DomainError("NOT_FOUND", "Not found");
}

export function invalid(path: string, message: string): never {
  throw new DomainError("VALIDATION_FAILED", "invalid request", {
    fieldErrors: [{ path, message }],
  });
}

export const conflict = (message: string): DomainError => new DomainError("CONFLICT", message);

export function one<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) return notFound();
  return row;
}

export const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());
export const today = (now: Date): string => now.toISOString().slice(0, 10);

/** Document references shown to people: Q-000001, O-000001. */
export const quoteRef = (no: number): string => `Q-${String(no).padStart(6, "0")}`;
export const orderRef = (no: number): string => `O-${String(no).padStart(6, "0")}`;

/** If-Match carries the row version (an ETag may quote it or mark it weak). Missing or malformed is a 422. */
export function parseIfMatch(header: string | undefined): number {
  const m = /^(?:W\/)?"?(\d{1,9})"?$/.exec(header?.trim() ?? "");
  if (m?.[1] === undefined) {
    throw new DomainError(
      "VALIDATION_FAILED",
      "If-Match header with the current version is required",
    );
  }
  return Number(m[1]);
}

export const stale = (): DomainError =>
  new DomainError("PRECONDITION_FAILED", "Version is out of date; reload and retry");

/** Next gapless number for a tenant and kind: one UPDATE ... RETURNING under the row lock, rolled back with the tx. */
export async function nextNo(
  tx: TxHandle,
  tenantId: string,
  kind: "quote" | "order",
): Promise<number> {
  const r = await tx.query<{ last_no: string }>(
    `insert into orders.counters (tenant_id, kind, last_no) values ($1, $2, 1)
     on conflict (tenant_id, kind) do update set last_no = orders.counters.last_no + 1
     returning last_no::text as last_no`,
    [tenantId, kind],
  );
  return Number(one(r.rows).last_no);
}

/** Keyset cursor: opaque base64url of the last id (UUIDv7, so id order is creation order). */
export function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, "base64url").toString("utf8");
  if (!UUID_RE.test(id)) invalid("after", "invalid cursor");
  return id;
}

/** Fetch limit + 1 rows; the extra row proves there is a next page without a count query. */
export function page<T extends { id: string }>(
  rows: readonly T[],
  limit: number,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  const more = rows.length > limit && last !== undefined;
  return {
    items,
    nextCursor: more ? Buffer.from(last.id, "utf8").toString("base64url") : null,
  };
}

/**
 * A command context that may carry a device actor: commands applied from the till (sync) set `actor`, so their events
 * say which terminal sent them. Plain CommandContext callers leave it out and the actor is the signed-in user.
 */
export type OrdersCtx = CommandContext & {
  readonly actor?: { type: "device" | "system"; id: string };
};

/** Outbox envelope, same shape as every module's events (one topic keyed by tenant). */
export function ordersEvent(
  def: { type: string; version: number; parse(v: unknown): { id: string } },
  ctx: OrdersCtx,
  subject: string,
  data: unknown,
): OutboxEvent {
  const e = def.parse({
    id: ctx.ids.uuidv7(),
    type: def.type,
    version: def.version,
    source: "api/orders",
    tenantId: ctx.tenant.tenantId,
    subject,
    time: ctx.now.toISOString(),
    correlationId: ctx.requestId,
    actor: ctx.actor ?? { type: "user", id: ctx.userId },
    data,
  });
  return {
    id: e.id,
    topic: ORDERS_TOPIC,
    key: ctx.tenant.tenantId,
    type: def.type,
    version: def.version,
    payload: e,
  };
}
