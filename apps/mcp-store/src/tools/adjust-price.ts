import { DomainError } from "@wise-biz/errors";
import { defineTool } from "@wise-biz/mcp-core";
import { variantNames } from "@wise-biz/module-catalog";
import {
  getPriceList,
  pricesByVariant,
  setPricesCommand,
  SetPricesSchema,
} from "@wise-biz/module-pricing";
import { z } from "zod";

import { runMcpCommand, shownVersion } from "../command.ts";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";

const MAX_WRITE_ROWS = 500;

/** As the console: a price list is tenant data, so a branch-limited member may not write it. */
function requireWrite(can: ToolContext<TxHandle>["can"]): void {
  if (!can("pricing:write", {})) throw new DomainError("NOT_FOUND", "Not found");
}

export const adjustPrice = defineTool({
  name: "adjust_price",
  description:
    `Set or remove (priceMinor null) up to ${String(MAX_WRITE_ROWS)} prices on one price list. Amounts are integer ` +
    "minor units of the list's currency. Get priceListId from list_price_lists. The first call only previews the change; show it to the user and call again " +
    "with confirmationToken only after they approve.",
  permission: "pricing:write",
  mode: "confirm",
  tenantWide: true,
  input: z.object({
    priceListId: z.uuid({ version: "v7" }),
    prices: SetPricesSchema.shape.prices.max(MAX_WRITE_ROWS),
  }),
  preview: async ({ priceListId, prices }, { principal, tx, can }: ToolContext<TxHandle>) => {
    requireWrite(can);
    const list = await getPriceList(tx, principal.tenantId, priceListId);
    if (list === undefined) throw new DomainError("NOT_FOUND", "Not found");
    const ids = prices.map((p) => p.variantId);
    const was = await pricesByVariant(tx, principal.tenantId, priceListId, ids);
    const names = await variantNames(tx, principal.tenantId, ids);
    const rows = prices.map((p) => ({
      variantId: p.variantId,
      name: names.get(p.variantId) ?? null,
      oldPriceMinor: was.get(p.variantId) ?? null,
      newPriceMinor: p.priceMinor,
    }));
    const changed = rows.filter((r) => r.oldPriceMinor !== r.newPriceMinor);
    return {
      data: {
        priceList: { id: list.id, name: list.name, currency: list.currency },
        rows,
        impact: {
          changed: changed.length,
          unchanged: rows.length - changed.length,
          removed: changed.filter((r) => r.newPriceMinor === null).length,
          unknownVariants: rows.filter((r) => r.name === null).length,
        },
      },
      // The write is refused if the list changed since this diff was shown.
      state: list.version,
    };
  },
  run: ({ priceListId, prices }, ctx: ToolContext<TxHandle>) => {
    requireWrite(ctx.can);
    return runMcpCommand(ctx, (command, state) =>
      setPricesCommand(ctx.tx, command, priceListId, { version: shownVersion(state), prices }),
    );
  },
});
