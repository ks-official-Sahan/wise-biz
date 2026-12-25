import { DomainError } from "@wise-biz/errors";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";
import type { Permission } from "@wise-biz/policy";

export const notFound = () => new DomainError("NOT_FOUND", "Not found");

/** Branch-narrowed reports: a branch the caller may not read is "Not found", as on the console. */
export const authorizeBranch =
  (ctx: ToolContext<TxHandle>, permission: Permission) => (branchId: string) => {
    if (!ctx.can(permission, { branchId })) throw notFound();
  };

/**
 * Whole-business stock reads (locations are not yet tied to branches here, so a branch-limited member sees none).
 * Matches the console, which checks the permission without a branch.
 */
export function requireAllBranches(ctx: ToolContext<TxHandle>, permission: Permission): void {
  if (ctx.principal.branchScope !== "all" || !ctx.can(permission, {})) throw notFound();
}
