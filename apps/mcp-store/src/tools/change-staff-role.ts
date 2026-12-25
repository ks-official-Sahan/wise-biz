import { defineTool } from "@wise-biz/mcp-core";
import {
  drizzleTenancyRepository as repo,
  MemberRolesUpdateSchema,
  updateMemberRolesCommand,
} from "@wise-biz/module-tenancy";
import { OWNER_ROLE } from "@wise-biz/policy";
import { z } from "zod";

import { runMcpCommand } from "../command.ts";
import { dryRunCommand, requireTenantWide, requireUnchanged } from "../preview.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";

const input = z.object({
  membershipId: z.uuid({ version: "v7" }),
  roleIds: MemberRolesUpdateSchema.shape.roleIds,
});

/** The console's command with the console's actor, so the owner-only and privilege-ceiling rules are the same. */
const update = (
  { principal, tx }: ToolContext<TxHandle>,
  ctx: CommandContext,
  { membershipId, roleIds }: z.output<typeof input>,
): Promise<CommandResult> =>
  updateMemberRolesCommand(
    repo,
    tx,
    ctx,
    membershipId,
    { roleIds },
    { isOwner: principal.roles.includes(OWNER_ROLE), roles: principal.roles },
  );

/** What the preview showed of the member; roles and branch scope as they were before the write. */
const before = (result: CommandResult) =>
  result.audit[0]?.before as { roles: string[]; branchIds: string[] | null };

export const changeStaffRole = defineTool({
  name: "change_staff_role",
  description:
    "Replace one staff member's roles (by membership id and role ids). The first call only previews the change; show " +
    "it to the user and call again with confirmationToken only after they approve.",
  permission: "tenancy:manage",
  mode: "confirm",
  tenantWide: true,
  input,
  preview: async (args, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "tenancy:manage");
    const was = before(await dryRunCommand(ctx, (command) => update(ctx, command, args)));
    const roles = await repo.findRoles(ctx.tx, ctx.principal.tenantId, args.roleIds);
    return {
      data: {
        membershipId: args.membershipId,
        oldRoles: was.roles,
        newRoles: roles.map((r) => r.name).sort(),
        branchIds: was.branchIds,
      },
      state: was,
    };
  },
  run: (args, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "tenancy:manage");
    return runMcpCommand(ctx, async (command, shown) => {
      const result = await update(ctx, command, args);
      requireUnchanged(shown, before(result));
      return result;
    });
  },
});
