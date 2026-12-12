import { variantNames } from "@wise-biz/module-catalog";
import {
  batchSalePrices,
  commitReservations,
  releaseReservations,
  reserve,
} from "@wise-biz/module-inventory";
import { quote } from "@wise-biz/module-pricing";
import { letterhead } from "@wise-biz/module-tenancy";

import { procurementRefs } from "./procurement-ports.ts";
import { salesPorts } from "./sales-ports.ts";

import type { OrdersDeps } from "@wise-biz/module-orders";

/**
 * Orders holds stock through inventory's reservations and freezes prices through pricing's quote, in the caller's
 * tenant transaction (RLS applies). Modules never import each other (AGENTS.md rule 9); the bridges live here.
 */
/** Payments supplies `gatewayRefunds` in modules.ts: it needs the payments module, built after orders. */
export const ordersPorts: Omit<OrdersDeps, "gatewayRefunds"> = {
  inventory: { reserve, releaseReservations, commitReservations },
  pricing: {
    // Same bridge as sales: a batch's own sale price wins over the list.
    quote: (tx, tenantId, input, at) =>
      quote(
        tx,
        tenantId,
        { priceListId: input.priceListId, lines: input.lines.map((l) => ({ ...l })) },
        at,
        batchSalePrices,
      ),
  },
  refs: procurementRefs,
  docs: { letterhead, variantNames },
  operators: {
    // Same tenancy query as sales (active membership; owner = all; unconditional grants only), not a second copy of it.
    can: async (tx, tenantId, userId, permission) => {
      const op = (await salesPorts.tenancy.operators(tx, tenantId, [userId])).get(userId);
      return op?.active === true && (op.permissions === "all" || op.permissions.has(permission));
    },
  },
  sales: {
    // Primary key lookup (tenant_id, id); voided sales do not carry a quote.
    saleBranch: async (tx, tenantId, saleId) => {
      const r = await tx.query<{ branch_id: string }>(
        "select branch_id from sales.sales where tenant_id = $1 and id = $2 and status = 'completed'",
        [tenantId, saleId],
      );
      return r.rows[0]?.branch_id ?? null;
    },
  },
};
