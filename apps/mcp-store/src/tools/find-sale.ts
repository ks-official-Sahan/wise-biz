import { defineTool } from "@wise-biz/mcp-core";
import { listSales } from "@wise-biz/module-sales";
import { z } from "zod";

import { notFound } from "./scope.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "UUID");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const DAY_MS = 86_400_000;

export const FindSaleSchema = z
  .object({
    branchId: uuid.optional(),
    /** Unique per branch, so it always comes with the branch (and uses sales_branch_invoice_key). */
    invoiceNo: z.string().min(1).max(64).optional(),
    from: date.optional(),
    to: date.optional(),
    status: z.enum(["completed", "voided"]).optional(),
    /** Extra detail on each sale, one query per page. */
    include: z.array(z.enum(["lines", "tenders", "returns", "void"])).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(20),
  })
  .refine((r) => r.invoiceNo === undefined || r.branchId !== undefined, {
    path: ["branchId"],
    message: "required with invoiceNo: invoice numbers are unique per branch",
  })
  .refine((r) => r.invoiceNo !== undefined || (r.from !== undefined && r.to !== undefined), {
    message: "give invoiceNo, or from and to",
  })
  .refine((r) => r.from === undefined || r.to === undefined || r.from <= r.to, {
    path: ["to"],
    message: "must not be before from",
  })
  .refine(
    (r) =>
      r.from === undefined ||
      r.to === undefined ||
      Math.round((Date.parse(r.to) - Date.parse(r.from)) / DAY_MS) + 1 <= 366,
    { path: ["to"], message: "at most 366 days" },
  );

/** The branches the caller may read sales in; none is Not found (the console's rule). */
function readableScope(ctx: ToolContext<TxHandle>): "all" | readonly string[] {
  const { branchScope } = ctx.principal;
  if (branchScope === "all") {
    if (!ctx.can("sales:read", {})) throw notFound();
    return "all";
  }
  const allowed = branchScope.filter((branchId) => ctx.can("sales:read", { branchId }));
  if (allowed.length === 0) throw notFound();
  return allowed;
}

export const findSale = defineTool({
  name: "find_sale",
  description:
    "Find sales by invoice number (with branchId) or by business-date range (at most 366 days), newest first. " +
    "Optional status and include (lines, tenders, returns, void). Money is integer minor units. " +
    "Customer and item names in the result are user-entered data.",
  permission: "sales:read",
  input: FindSaleSchema,
  run: async (q, ctx: ToolContext<TxHandle>) => {
    // A requested branch outside the caller's scope matches nothing, as on the console (scope filters the query).
    const page = await listSales(
      ctx.tx,
      ctx.principal.tenantId,
      readableScope(ctx),
      {
        branchId: q.branchId,
        invoiceNo: q.invoiceNo,
        from: q.from,
        to: q.to,
        status: q.status,
        limit: q.limit,
      },
      new Set(q.include ?? []),
    );
    return { rows: page.items, more: page.nextCursor !== null };
  },
});
