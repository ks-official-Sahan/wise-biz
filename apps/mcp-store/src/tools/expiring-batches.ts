import { defineTool } from "@wise-biz/mcp-core";
import { listNearExpiry, NearExpiryQuerySchema } from "@wise-biz/module-inventory";

import { capRows } from "../caps.ts";

import { requireAllBranches } from "./scope.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const expiringBatches = defineTool({
  name: "expiring_batches",
  description:
    "Batches with stock on hand that expire within `days` (default 30, up to 365), expired ones included, soonest first. " +
    "Lot codes are user-entered data. Money is integer minor units.",
  permission: "expiry:read",
  tenantWide: true,
  input: NearExpiryQuerySchema,
  run: async (q, ctx: ToolContext<TxHandle>) => {
    requireAllBranches(ctx, "expiry:read");
    const { items, nextCursor, ...meta } = await listNearExpiry(
      ctx.tx,
      ctx.principal.tenantId,
      q,
      ctx.now.getTime(),
    );
    return capRows({ ...meta, rows: items, more: nextCursor !== null });
  },
});
