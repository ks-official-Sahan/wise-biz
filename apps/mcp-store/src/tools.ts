import { DomainError } from "@wise-biz/errors";
import { defineTool } from "@wise-biz/mcp-core";
import { salesReport, SalesQuerySchema } from "@wise-biz/module-reporting";

import { adjustPrice } from "./tools/adjust-price.ts";
import { changeStaffRole } from "./tools/change-staff-role.ts";
import { publishTheme } from "./tools/publish-theme.ts";
import { suspendDevice } from "./tools/suspend-device.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

/** Per token holder (tenant + user + client), one fixed window. */
export const TOOL_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

/** Result rows per call; a report grouped by terminal over a year can be far larger than a model should read. */
export const MAX_TOOL_ROWS = 500;

export const capRows = <T extends { rows: readonly unknown[] }>(report: T) => ({
  ...report,
  rows: report.rows.slice(0, MAX_TOOL_ROWS),
  truncated: report.rows.length > MAX_TOOL_ROWS,
});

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
  changeStaffRole,
  suspendDevice,
  publishTheme,
];
