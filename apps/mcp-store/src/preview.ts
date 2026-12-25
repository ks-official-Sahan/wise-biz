import { DomainError } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { Permission } from "@wise-biz/policy";

/** As the console, which authorizes these commands with no resource: a branch-limited member may not. */
export function requireTenantWide(can: ToolContext<TxHandle>["can"], permission: Permission): void {
  if (!can(permission, {})) throw new DomainError("NOT_FOUND", "Not found");
}

/**
 * A preview that applies the module's own rules: the command runs, then its writes are rolled back. Its audit and
 * events are only returned, never appended.
 */
export async function dryRunCommand(
  { principal, tx, now }: ToolContext<TxHandle>,
  handler: (ctx: CommandContext) => Promise<CommandResult>,
): Promise<CommandResult> {
  const { tenantId, userId, requestId } = principal;
  await tx.query("savepoint mcp_preview");
  // A failing command needs no rollback here: it aborts the whole tool transaction.
  const result = await handler({
    tenant: { tenantId, userId, requestId },
    userId,
    requestId,
    now,
    ids: { uuidv7 },
  });
  await tx.query("rollback to savepoint mcp_preview");
  return result;
}

/** Throws inside the write's transaction, so what the command already wrote is rolled back. */
export function requireUnchanged(shown: unknown, current: unknown): void {
  if (JSON.stringify(shown) !== JSON.stringify(current)) {
    throw new DomainError("CONFLICT", "This changed since the preview. Get a new preview.");
  }
}
