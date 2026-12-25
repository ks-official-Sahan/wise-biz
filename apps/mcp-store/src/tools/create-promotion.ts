import { defineTool } from "@wise-biz/mcp-core";
import { variantNames } from "@wise-biz/module-catalog";
import { createPromotionCommand, CreatePromotionSchema } from "@wise-biz/module-pricing";

import { runMcpCommand } from "../command.ts";
import { requireTenantWide } from "../composition.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const createPromotion = defineTool({
  name: "create_promotion",
  description:
    "Create a promotion as a draft; it affects no sale until a person publishes it in the console. Amounts are " +
    "integer minor units, percentages are basis points. The first call only previews; show it to the user and call " +
    "again with confirmationToken only after they approve.",
  permission: "pricing:write",
  mode: "confirm",
  tenantWide: true,
  input: CreatePromotionSchema,
  preview: async (promotion, { principal, tx, can }: ToolContext<TxHandle>) => {
    requireTenantWide(can, "pricing:write");
    const { target, effect } = promotion;
    const variantIds = [
      ...new Set([
        ...(target.kind === "items" ? (target.variantIds ?? []) : []),
        ...(effect.kind === "bundle" ? effect.components.map((c) => c.variantId) : []),
      ]),
    ];
    const names = await variantNames(tx, principal.tenantId, variantIds);
    return {
      data: {
        promotion: { ...promotion, status: "draft" },
        targets: variantIds.map((variantId) => ({
          variantId,
          name: names.get(variantId) ?? null,
        })),
        impact: {
          variants: variantIds.length,
          categories: target.kind === "items" ? (target.categoryIds?.length ?? 0) : 0,
          unknownVariants: variantIds.length - names.size,
        },
      },
    };
  },
  run: (promotion, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "pricing:write");
    return runMcpCommand(ctx, (command) => createPromotionCommand(ctx.tx, command, promotion));
  },
});
