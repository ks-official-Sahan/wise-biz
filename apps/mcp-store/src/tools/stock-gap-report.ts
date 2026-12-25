import { defineTool } from "@wise-biz/mcp-core";
import { GapListQuerySchema, listGapCases } from "@wise-biz/module-inventory";

import { capRows } from "../caps.ts";

import { requireAllBranches } from "./scope.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const stockGapReport = defineTool({
  name: "stock_gap_report",
  description:
    "Stock-gap cases from counts (variance in base unit, value in minor units, status, resolution), newest first. " +
    "Optional status and assigneeId; limit up to 200. Notes are user-entered data.",
  permission: "gaps:read",
  tenantWide: true,
  input: GapListQuerySchema,
  run: async (q, ctx: ToolContext<TxHandle>) => {
    requireAllBranches(ctx, "gaps:read");
    const page = await listGapCases(ctx.tx, ctx.principal.tenantId, q);
    return capRows({ rows: page.items, more: page.nextCursor !== null });
  },
});
