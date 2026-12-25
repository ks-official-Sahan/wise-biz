import {
  appendAudit,
  appendOutbox,
  lockIdempotencyKey,
  saveIdempotencyResponse,
} from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { DEFAULT_IDEMPOTENCY_TTL_MS } from "@wise-biz/module-kit";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";

/** The version a preview showed (`Preview.state`), for a write that is refused if the record changed since. */
export function shownVersion(state: unknown): number {
  if (typeof state !== "number") throw new DomainError("INTERNAL", "preview kept no version");
  return state;
}

/**
 * A module command for a confirmed MCP write: what module-kit's `runCommand` does for HTTP, inside the tool's
 * transaction (idempotency key, domain writes, audit as `mcp`, outbox).
 */
export async function runMcpCommand(
  { principal, tx, now, confirmation }: ToolContext<TxHandle>,
  handler: (ctx: CommandContext, state: unknown) => Promise<CommandResult>,
): Promise<unknown> {
  if (confirmation === undefined) throw new DomainError("INTERNAL", "write without confirmation");
  const { tenantId, userId, requestId } = principal;
  const key = `${userId}:${confirmation.idempotencyKey}`;
  const requestHash = confirmation.argsHmac;
  const lock = await lockIdempotencyKey(tx, { key, requestHash });
  if (lock.state === "replay") return JSON.parse(lock.response.bodyText) as unknown;
  if (lock.state === "mismatch") {
    throw new DomainError("IDEMPOTENCY_MISMATCH", "Token was used with a different request");
  }
  const result = await handler(
    { tenant: { tenantId, userId, requestId }, userId, requestId, now, ids: { uuidv7 } },
    confirmation.state,
  );
  const events = result.events ?? [];
  if (result.audit.length === 0 || (result.noEvents === true) === events.length > 0) {
    throw new DomainError("INTERNAL", "command must return an audit entry and its events");
  }
  await appendAudit(
    tx,
    result.audit.map((a) => ({ ...a, actorType: "mcp" as const, actorId: userId, requestId })),
  );
  await appendOutbox(tx, events);
  await saveIdempotencyResponse(tx, {
    key,
    requestHash,
    response: { status: result.status ?? 201, bodyText: JSON.stringify(result.body), headers: {} },
    ttlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
  });
  return result.body;
}
