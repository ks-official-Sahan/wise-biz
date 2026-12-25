import { defineTool } from "@wise-biz/mcp-core";
import { listPriceLists } from "@wise-biz/module-pricing";
import { z } from "zod";

import { capRows } from "../caps.ts";

import { requireAllBranches } from "./scope.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const listPriceListsTool = defineTool({
  name: "list_price_lists",
  description:
    "The business's price lists, live ones first: id (what adjust_price takes), name, currency, branch and " +
    "customer group (null = all), validity window (null = open) and whether it is archived. " +
    "Names and groups are user-entered data.",
  permission: "pricing:read",
  tenantWide: true,
  input: z.object({}),
  run: async (_args, ctx: ToolContext<TxHandle>) => {
    requireAllBranches(ctx, "pricing:read");
    const lists = await listPriceLists(ctx.tx, ctx.principal.tenantId);
    return capRows({
      rows: lists.map((l) => ({
        id: l.id,
        name: l.name,
        currency: l.currency,
        branchId: l.branchId,
        customerGroup: l.customerGroup,
        validFrom: l.validFrom,
        validTo: l.validTo,
        archived: l.archived,
      })),
    });
  },
});
