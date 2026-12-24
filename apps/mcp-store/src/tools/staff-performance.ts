import { defineTool } from "@wise-biz/mcp-core";
import { operatorsReport, RangeQuerySchema } from "@wise-biz/module-reporting";

import { capRows } from "../caps.ts";

import { authorizeBranch } from "./scope.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const staffPerformance = defineTool({
  name: "staff_performance",
  description:
    "Sales per staff operator (sales count, payable, average ticket, discounts, voids) for a business-date range " +
    "(at most 366 days). Money is integer minor units. Optional branchId. Sales before operators were recorded " +
    "show the nil UUID.",
  permission: "reporting:read",
  input: RangeQuerySchema,
  run: async (query, ctx: ToolContext<TxHandle>) =>
    capRows(
      await operatorsReport(
        ctx.tx,
        ctx.principal.tenantId,
        query,
        ctx.principal.branchScope,
        authorizeBranch(ctx, "reporting:read"),
      ),
    ),
});
