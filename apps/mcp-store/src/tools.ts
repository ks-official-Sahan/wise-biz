import { DomainError } from "@wise-biz/errors";
import { defineTool } from "@wise-biz/mcp-core";
import { salesReport, SalesQuerySchema } from "@wise-biz/module-reporting";

import { capRows, MAX_TOOL_ROWS } from "./caps.ts";
import { adjustPrice } from "./tools/adjust-price.ts";
import { adjustStock } from "./tools/adjust-stock.ts";
import { changeStaffRole } from "./tools/change-staff-role.ts";
import { createPromotion } from "./tools/create-promotion.ts";
import { draftPo } from "./tools/draft-po.ts";
import { expiringBatches } from "./tools/expiring-batches.ts";
import { findSale } from "./tools/find-sale.ts";
import { listPriceListsTool } from "./tools/list-price-lists.ts";
import { lowStock } from "./tools/low-stock.ts";
import { pausePromotion } from "./tools/pause-promotion.ts";
import { publishTheme } from "./tools/publish-theme.ts";
import { staffPerformance } from "./tools/staff-performance.ts";
import { stockGapReport } from "./tools/stock-gap-report.ts";
import { stockLevel } from "./tools/stock-level.ts";
import { suspendDevice } from "./tools/suspend-device.ts";
import { topProducts } from "./tools/top-products.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

/** Per token holder (tenant + user + client), one fixed window. */
export const TOOL_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

export const storeTools = [
  defineTool({
    name: "sales_summary",
    description:
      "Sales by day, branch or terminal for a business-date range (at most 366 days), net of voids. " +
      `Amounts are integer minor units of the given currency. At most ${String(MAX_TOOL_ROWS)} rows: ` +
      "narrow the range when truncated is true.",
    permission: "reporting:read",
    input: SalesQuerySchema,
    run: async (query, { principal, tx, can }: ToolContext<TxHandle>) =>
      capRows(
        await salesReport(tx, principal.tenantId, query, principal.branchScope, (branchId) => {
          if (!can("reporting:read", { branchId })) {
            throw new DomainError("NOT_FOUND", "Not found");
          }
        }),
      ),
  }),
  adjustPrice,
  listPriceListsTool,
  topProducts,
  staffPerformance,
  findSale,
  stockLevel,
  lowStock,
  expiringBatches,
  stockGapReport,
  createPromotion,
  pausePromotion,
  adjustStock,
  draftPo,
  changeStaffRole,
  suspendDevice,
  publishTheme,
];
