import { defineTool } from "@wise-biz/mcp-core";
import { ProductsQuerySchema, productsReport } from "@wise-biz/module-reporting";

import { capRows } from "../caps.ts";

import { authorizeBranch } from "./scope.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const topProducts = defineTool({
  name: "top_products",
  description:
    "Best-selling products (SKU, quantity, revenue, cost, profit, refunds) for a business-date range (at most 366 days), " +
    "by revenue before returns. Money is integer minor units. Optional branchId; limit up to 200.",
  permission: "reporting:read",
  input: ProductsQuerySchema,
  run: async (query, ctx: ToolContext<TxHandle>) =>
    capRows(
      await productsReport(
        ctx.tx,
        ctx.principal.tenantId,
        query,
        ctx.principal.branchScope,
        authorizeBranch(ctx, "reporting:read"),
      ),
    ),
});
