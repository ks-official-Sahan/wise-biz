import { DomainError } from "@wise-biz/errors";
import { defineTool } from "@wise-biz/mcp-core";
import { salesReport, SalesQuerySchema } from "@wise-biz/module-reporting";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

/** Per token holder (tenant + user + client), one fixed window. */
export const TOOL_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

export const storeTools = [
  defineTool({
    name: "sales_summary",
    description:
      "Sales by day, branch or terminal for a business-date range (at most 366 days), net of voids. " +
      "Amounts are integer minor units of the given currency.",
    permission: "reporting:read",
    input: SalesQuerySchema,
    run: (query, { principal, tx, can }: ToolContext<TxHandle>) =>
      salesReport(tx, principal.tenantId, query, principal.branchScope, (branchId) => {
        if (!can("reporting:read", { branchId })) throw new DomainError("NOT_FOUND", "Not found");
      }),
  }),
];
