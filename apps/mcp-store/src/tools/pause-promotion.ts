import { DomainError } from "@wise-biz/errors";
import { defineTool } from "@wise-biz/mcp-core";
import { getPromotion, transitionPromotionCommand } from "@wise-biz/module-pricing";
import { z } from "zod";

import { runMcpCommand, shownVersion } from "../command.ts";
import { requireTenantWide } from "../composition.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const pausePromotion = defineTool({
  name: "pause_promotion",
  description:
    "Stop a published promotion by archiving it. It cannot be resumed: create a new one to run it again. The first " +
    "call only previews; show it to the user and call again with confirmationToken only after they approve.",
  permission: "pricing:write",
  mode: "confirm",
  tenantWide: true,
  input: z.object({ promotionId: z.uuid({ version: "v7" }) }),
  preview: async ({ promotionId }, { principal, tx, can }: ToolContext<TxHandle>) => {
    requireTenantWide(can, "pricing:write");
    const promotion = await getPromotion(tx, principal.tenantId, promotionId);
    if (promotion === undefined) throw new DomainError("NOT_FOUND", "Not found");
    if (promotion.status !== "published") {
      throw new DomainError("CONFLICT", "Only a published promotion can be paused.");
    }
    return {
      data: { promotion, change: { from: promotion.status, to: "archived" } },
      // The write is refused if the promotion changed since it was shown.
      state: promotion.version,
    };
  },
  run: ({ promotionId }, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "pricing:write");
    return runMcpCommand(ctx, (command, state) =>
      transitionPromotionCommand(ctx.tx, command, promotionId, "archived", shownVersion(state)),
    );
  },
});
