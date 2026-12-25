import { DomainError } from "@wise-biz/errors";
import { defineTool } from "@wise-biz/mcp-core";
import { variantNames } from "@wise-biz/module-catalog";
import {
  adjustCommand,
  AdjustSchema,
  fromQty4,
  NO_BATCH,
  onHand,
  toQty4,
} from "@wise-biz/module-inventory";

import { runMcpCommand } from "../command.ts";
import { refs, requireTenantWide } from "../composition.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

export const adjustStock = defineTool({
  name: "adjust_stock",
  description:
    "Correct stock at one location with a reason: each line's qty is a signed change (not the new total), recorded " +
    "as a ledger movement. At most 500 lines. The first call only previews; show it to the user and call again with " +
    "confirmationToken only after they approve.",
  permission: "inventory:adjust",
  mode: "confirm",
  tenantWide: true,
  input: AdjustSchema,
  preview: async ({ locationId, reason, lines }, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "inventory:adjust", { amountMinor: 0 });
    const { tx, principal } = ctx;
    if (!(await refs.locationExists(tx, principal.tenantId, locationId))) {
      throw new DomainError("NOT_FOUND", "Unknown location.");
    }
    const ids = lines.map((l) => l.variantId);
    const names = await variantNames(tx, principal.tenantId, ids);
    const balances = await onHand(tx, principal.tenantId, locationId, ids);
    const have = new Map(balances.map((b) => [`${b.variantId}|${b.batchId}`, b.qty]));
    const rows = lines.map((l) => {
      const before = toQty4(have.get(`${l.variantId}|${l.batchId ?? NO_BATCH}`) ?? "0");
      return {
        variantId: l.variantId,
        batchId: l.batchId ?? null,
        name: names.get(l.variantId) ?? null,
        onHand: fromQty4(before),
        delta: l.qty,
        after: fromQty4(before + toQty4(l.qty)),
      };
    });
    return {
      data: {
        locationId,
        reason,
        rows,
        impact: {
          lines: rows.length,
          unknownVariants: rows.filter((r) => r.name === null).length,
          negativeAfter: rows.filter((r) => toQty4(r.after) < 0n).length,
        },
      },
    };
  },
  run: (adjustment, ctx: ToolContext<TxHandle>) => {
    requireTenantWide(ctx.can, "inventory:adjust", { amountMinor: 0 });
    return runMcpCommand(ctx, (command) =>
      adjustCommand(ctx.tx, command, adjustment, {
        locationExists: (...args) => refs.locationExists(...args),
        authorizeValue: (amountMinor) => {
          requireTenantWide(ctx.can, "inventory:adjust", { amountMinor });
        },
      }),
    );
  },
});
