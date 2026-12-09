import { DomainError } from "@wise-biz/errors";

import { CUSTOMERS_TOPIC } from "../events.ts";

import type { OutboxEvent } from "@wise-biz/db";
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

/** Unique-violation constraint name (pg 23505), else undefined. */
export function uniqueViolation(e: unknown): string | undefined {
  const x = e as { code?: string; constraint?: string } | null;
  return x?.code === "23505" ? (x.constraint ?? "") : undefined;
}

/** Keyset cursor over (sort key, id): base64url of "<key>|<id>". A forged cursor is a 422, never SQL. */
export const encodeCursor = (key: string, id: string): string =>
  Buffer.from(`${key}|${id}`, "utf8").toString("base64url");

export function decodeCursor(cursor: string): { key: string; id: string } {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const cut = text.lastIndexOf("|");
  const id = text.slice(cut + 1);
  if (cut < 0 || !UUID_RE.test(id) || text.includes("\u0000")) invalid("after", "invalid cursor");
  return { key: text.slice(0, cut), id };
}

/** Fetch limit + 1 rows; the extra row proves there is a next page without a count query. */
export function page<T>(
  rows: readonly T[],
  limit: number,
  cursorOf: (last: T) => string,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit && last !== undefined ? cursorOf(last) : null };
}

interface EventBase {
  tenantId: string;
  now: Date;
  requestId: string;
  ids: { uuidv7(): string };
  actor: { type: "user" | "device" | "system"; id: string };
  source?: string;
}

interface EventDef {
  type: string;
  version: number;
  parse(v: unknown): { id: string };
}

export function buildEvent(
  def: EventDef,
  b: EventBase,
  subject: string,
  data: unknown,
): OutboxEvent {
  const e = def.parse({
    id: b.ids.uuidv7(),
    type: def.type,
    version: def.version,
    source: b.source ?? "api/customers",
    tenantId: b.tenantId,
    subject,
    time: b.now.toISOString(),
    correlationId: b.requestId,
    actor: b.actor,
    data,
  });
  return {
    id: e.id,
    topic: CUSTOMERS_TOPIC,
    key: b.tenantId,
    type: def.type,
    version: def.version,
    payload: e,
  };
}

export const customersEvent = (
  def: EventDef,
  ctx: CommandContext,
  subject: string,
  data: unknown,
): OutboxEvent =>
  buildEvent(
    def,
    {
      tenantId: ctx.tenant.tenantId,
      now: ctx.now,
      requestId: ctx.requestId,
      ids: ctx.ids,
      actor: { type: "user", id: ctx.userId },
    },
    subject,
    data,
  );
