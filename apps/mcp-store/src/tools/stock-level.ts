import { defineTool } from "@wise-biz/mcp-core";
import { listBalances } from "@wise-biz/module-inventory";
import { z } from "zod";

import { capRows, MAX_TOOL_ROWS } from "../caps.ts";

import { requireAllBranches } from "./scope.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "UUID");

export const StockLevelSchema = z
  .object({
    locationId: uuid.optional(),
    variantId: uuid.optional(),
    limit: z.coerce.number().int().min(1).max(MAX_TOOL_ROWS).default(200),
  })
  .refine((r) => r.locationId !== undefined || r.variantId !== undefined, {
    message: "give locationId or variantId",
  });

export const stockLevel = defineTool({
  name: "stock_level",
  description:
    "On-hand and reserved quantity (base unit, decimal string) per location and variant, summed over batches. " +
    "Give locationId, variantId or both. Limit up to 500.",
  permission: "inventory:read",
  tenantWide: true,
  input: StockLevelSchema,
  run: async (q, ctx: ToolContext<TxHandle>) => {
    requireAllBranches(ctx, "inventory:read");
    const page = await listBalances(ctx.tx, ctx.principal.tenantId, q);
    return capRows({ rows: page.items, more: page.nextCursor !== null });
  },
});
