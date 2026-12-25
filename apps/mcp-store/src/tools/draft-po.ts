import { DomainError } from "@wise-biz/errors";
import { defineTool } from "@wise-biz/mcp-core";
import { variantNames } from "@wise-biz/module-catalog";
import {
  createPoCommand,
  CreatePoSchema,
  getSupplier,
  totalMinor,
} from "@wise-biz/module-procurement";
import { z } from "zod";

import { runMcpCommand } from "../command.ts";
import { refs, requireTenantWide } from "../composition.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const draftPo = defineTool({
  name: "draft_po",
  description:
    "Create a purchase order as a draft. It is never sent to the supplier: a person reviews and sends it in the " +
    "console. Costs are integer minor units of the supplier's currency; at most 500 lines. The first call only " +
    "previews; show it to the user and call again with confirmationToken only after they approve.",
  permission: "procurement:write",
  mode: "confirm",
  tenantWide: true,
  // The shape only: the schema's `meta` id would turn the tool's root JSON schema into a `$ref`.
  input: z.object(CreatePoSchema.shape),
  preview: async (po, { principal, tx, can }: ToolContext<TxHandle>) => {
    requireTenantWide(can, "procurement:write");
    const { tenantId } = principal;
    const supplier = await getSupplier(tx, tenantId, po.supplierId);
    if (supplier.archivedAt !== null) throw new DomainError("CONFLICT", "Archived supplier.");
    if (
      !(await refs.branchExists(tx, tenantId, po.branchId)) ||
      !(await refs.locationExists(tx, tenantId, po.locationId))
    ) {
      throw new DomainError("NOT_FOUND", "Unknown branch or location.");
    }
    const names = await variantNames(
      tx,
      tenantId,
      po.lines.map((l) => l.variantId),
    );
    const rows = po.lines.map((l) => ({ ...l, name: names.get(l.variantId) ?? null }));
    return {
      data: {
        supplier: { id: supplier.id, name: supplier.name, currency: supplier.currency },
        branchId: po.branchId,
        locationId: po.locationId,
        expectedOn: po.expectedOn,
        status: "draft",
        rows,
        totalMinor: totalMinor(
          po.lines.map((l) => ({ qty: l.orderedQty, unitCostMinor: l.unitCostMinor })),
          supplier.currency,
        ),
        impact: {
          lines: rows.length,
          unknownVariants: rows.filter((r) => r.name === null).length,
        },
      },
    };
  },
  run: (po, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "procurement:write");
    return runMcpCommand(ctx, (command) => createPoCommand(ctx.tx, command, po, refs));
  },
});
