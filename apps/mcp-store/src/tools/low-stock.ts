import { defineTool } from "@wise-biz/mcp-core";
import { lowStockCounts } from "@wise-biz/module-inventory";
import { z } from "zod";

import { capRows } from "../caps.ts";

import { requireAllBranches } from "./scope.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const lowStock = defineTool({
  name: "low_stock",
  description:
    "Number of variants below their minimum, per location (the low-stock evaluator's flags).",
  permission: "inventory:read",
  tenantWide: true,
  input: z.object({}),
  run: async (_args, ctx: ToolContext<TxHandle>) => {
    requireAllBranches(ctx, "inventory:read");
    return capRows({ rows: await lowStockCounts(ctx.tx, ctx.principal.tenantId) });
  },
});
