import { DomainError } from "@wise-biz/errors";

import { operators, products, salesSummary } from "./queries.ts";

import type { Q } from "./apply.ts";
import type { Range } from "./queries.ts";
import type { SalesQuerySchema } from "./schemas.ts";
import type { z } from "zod";

/**
 * Narrows a report to what the caller may read. Every branch (or no branch scope at all): the filter as asked. Some branches: the asked one, or all
 * of theirs, each authorized (`authorizeBranch` throws); none at all is not found.
 */
export function reportRange(
  query: { from: string; to: string; branchId?: string | undefined },
  caller: { kind?: string; branchScope?: "all" | readonly string[] },
  authorizeBranch: (branchId: string) => void,
): Range {
  const { branchId, ...range } = query;
  const branchScope = caller.branchScope ?? "all";
  if (branchScope === "all") {
    return branchId === undefined ? range : { ...range, branchIds: [branchId] };
  }
  const wanted = branchId === undefined ? [...branchScope] : [branchId];
  if (wanted.length === 0) throw new DomainError("NOT_FOUND", "Not found");
  for (const b of wanted) authorizeBranch(b);
  return { ...range, branchIds: wanted };
}

/** The sales report as `GET /v1/reporting/sales` returns it, for callers outside HTTP (Store MCP). */
export async function salesReport(
  q: Q,
  tenantId: string,
  query: z.output<typeof SalesQuerySchema>,
  branchScope: "all" | readonly string[],
  authorizeBranch: (branchId: string) => void,
) {
  const { groupBy, ...rest } = query;
  const range = reportRange(rest, { branchScope }, authorizeBranch);
  return { groupBy, rows: await salesSummary(q, tenantId, range, groupBy) };
}

/** Best sellers, as `GET /v1/reporting/products` returns them (Store MCP). */
export async function productsReport(
  q: Q,
  tenantId: string,
  query: { from: string; to: string; branchId?: string | undefined; limit: number },
  branchScope: "all" | readonly string[],
  authorizeBranch: (branchId: string) => void,
) {
  const { limit, ...rest } = query;
  const range = reportRange(rest, { branchScope }, authorizeBranch);
  return { rows: await products(q, tenantId, range, limit) };
}

/** Sales per operator, as `GET /v1/reporting/operators` returns them (Store MCP staff report). */
export async function operatorsReport(
  q: Q,
  tenantId: string,
  query: { from: string; to: string; branchId?: string | undefined },
  branchScope: "all" | readonly string[],
  authorizeBranch: (branchId: string) => void,
) {
  const range = reportRange(query, { branchScope }, authorizeBranch);
  return { rows: await operators(q, tenantId, range) };
}
