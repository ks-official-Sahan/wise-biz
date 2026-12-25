import { defineTool } from "@wise-biz/mcp-core";
import { updateDeviceCommand } from "@wise-biz/module-devices";
import { z } from "zod";

import { runMcpCommand } from "../command.ts";
import { dryRunCommand, requireTenantWide, requireUnchanged } from "../preview.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";
import type { DeviceDto } from "@wise-biz/module-devices";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";

const input = z.object({ deviceId: z.uuid({ version: "v7" }) });

// Only the status is ever sent, so the command reaches neither the branch check nor the plan limit.
const suspend = (tx: TxHandle, ctx: CommandContext, deviceId: string): Promise<CommandResult> =>
  updateDeviceCommand(tx, ctx, deviceId, { status: "suspended" }, () => Promise.resolve(false), {});

const before = (result: CommandResult) => {
  const { name, branchId, status } = result.audit[0]?.before as DeviceDto;
  return { name, branchId, status };
};

export const suspendDevice = defineTool({
  name: "suspend_device",
  description:
    "Suspend one terminal, so it can no longer sell or sync until the owner re-activates it in the console. The first " +
    "call only previews; show it to the user and call again with confirmationToken only after they approve.",
  permission: "devices:manage",
  mode: "confirm",
  tenantWide: true,
  input,
  preview: async ({ deviceId }, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "devices:manage");
    const was = before(await dryRunCommand(ctx, (command) => suspend(ctx.tx, command, deviceId)));
    const { status, ...device } = was;
    return {
      data: { deviceId, ...device, oldStatus: status, newStatus: "suspended" },
      state: was,
    };
  },
  run: ({ deviceId }, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "devices:manage");
    return runMcpCommand(ctx, async (command, shown) => {
      const result = await suspend(ctx.tx, command, deviceId);
      requireUnchanged(shown, before(result));
      return result;
    });
  },
});
