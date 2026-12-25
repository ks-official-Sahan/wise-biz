import { defineTool } from "@wise-biz/mcp-core";
import { loadTheme, publishCommand } from "@wise-biz/module-theming";
import { z } from "zod";

import { runMcpCommand } from "../command.ts";
import { dryRunCommand, requireTenantWide, requireUnchanged } from "../preview.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";
import type { CommandResult } from "@wise-biz/module-kit";

/** A draft is saved over in place (same id), so its content is what identifies the previewed one. */
const fingerprint = (result: CommandResult) => {
  const { id, name, input } = result.body as { id: string; name: string; input: unknown };
  return { id, name, input };
};

export const publishTheme = defineTool({
  name: "publish_theme",
  description:
    "Publish the current theme draft to every terminal and the storefront. The first call only previews the draft; " +
    "show it to the user and call again with confirmationToken only after they approve.",
  permission: "theming:write",
  mode: "confirm",
  tenantWide: true,
  input: z.object({}),
  preview: async (_args, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "theming:write");
    const { published } = await loadTheme(ctx.tx, ctx.principal.tenantId);
    const result = await dryRunCommand(ctx, (command) => publishCommand(ctx.tx, command));
    const draft = fingerprint(result);
    return {
      data: {
        draft,
        published: published && { name: published.name, input: published.input },
        newVersion: (result.body as { version: number }).version,
      },
      state: draft,
    };
  },
  run: (_args, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "theming:write");
    return runMcpCommand(ctx, async (command, shown) => {
      const result = await publishCommand(ctx.tx, command);
      requireUnchanged(shown, fingerprint(result));
      return result;
    });
  },
});
