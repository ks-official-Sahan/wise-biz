import { normQty } from "../domain/qty.ts";

import { invalid } from "./shared.ts";

import type { PricingPort } from "../port.ts";
import type { TxHandle } from "@wise-biz/db";

/** A line with its price frozen: unit price, discount, tax and total as the pricing engine returned them. */
export interface FrozenLine {
  variantId: string;
  qty: string;
  unitPriceMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
}

export interface LineView extends FrozenLine {
  line: number;
}

export interface Priced {
  currency: string;
  priceListId: string;
  lines: FrozenLine[];
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

/** One pricing call for the whole cart. Lines come back matched by their position id, in input order. */
export async function priceLines(
  tx: TxHandle,
  tenantId: string,
  pricing: PricingPort,
  priceListId: string,
  lines: readonly { variantId: string; qty: string }[],
  at: Date,
): Promise<Priced> {
  const cart = await pricing.quote(
    tx,
    tenantId,
    { priceListId, lines: lines.map((l, i) => ({ id: String(i + 1), ...l })) },
    at,
  );
  const byId = new Map(cart.lines.map((l) => [l.id, l]));
  const frozen = lines.map((l, i): FrozenLine => {
    const p = byId.get(String(i + 1));
    if (p === undefined) return invalid(`lines.${String(i)}`, "Could not be priced.");
    return {
      variantId: l.variantId,
      qty: l.qty,
      unitPriceMinor: p.unitPriceMinor,
      discountMinor: p.baseMinor - p.amountMinor,
      taxMinor: p.taxMinor,
      totalMinor: p.totalMinor,
    };
  });
  return {
    currency: cart.currency,
    priceListId,
    lines: frozen,
    discountMinor: sum(frozen.map((l) => l.discountMinor)),
    taxMinor: sum(frozen.map((l) => l.taxMinor)),
    totalMinor: sum(frozen.map((l) => l.totalMinor)),
  };
}

type Kind = "quote" | "order";
// Fixed identifiers, never user input.
const T = {
  quote: { table: "orders.quote_lines", fk: "quote_id" },
  order: { table: "orders.order_lines", fk: "order_id" },
} as const;

/** Lines of many documents in one query (no N+1), grouped by document id. Index: the table's primary key prefix. */
export async function loadLines(
  tx: TxHandle,
  tenantId: string,
  kind: Kind,
  ids: readonly string[],
): Promise<Map<string, LineView[]>> {
  const out = new Map<string, LineView[]>();
  if (ids.length === 0) return out;
  const { table, fk } = T[kind];
  const r = await tx.query<{
    doc: string;
    line: number;
    variant_id: string;
    qty: string;
    unit_price_minor: string;
    discount_minor: string;
    tax_minor: string;
    total_minor: string;
  }>(
    `select ${fk} as doc, line, variant_id, qty::text as qty, unit_price_minor::text as unit_price_minor,
            discount_minor::text as discount_minor, tax_minor::text as tax_minor, total_minor::text as total_minor
       from ${table} where tenant_id = $1 and ${fk} = any($2::uuid[]) order by ${fk}, line`,
    [tenantId, [...ids]],
  );
  for (const x of r.rows) {
    const list = out.get(x.doc) ?? [];
    list.push({
      line: x.line,
      variantId: x.variant_id,
      qty: normQty(x.qty),
      unitPriceMinor: Number(x.unit_price_minor),
      discountMinor: Number(x.discount_minor),
      taxMinor: Number(x.tax_minor),
      totalMinor: Number(x.total_minor),
    });
    out.set(x.doc, list);
  }
  return out;
}

/** Insert all lines of one document in one statement. */
export async function insertLines(
  tx: TxHandle,
  tenantId: string,
  kind: Kind,
  docId: string,
  lines: readonly FrozenLine[],
): Promise<void> {
  const { table, fk } = T[kind];
  await tx.query(
    `insert into ${table} (tenant_id, ${fk}, line, variant_id, qty, unit_price_minor, discount_minor, tax_minor, total_minor)
     select $1, $2, x.line, x.variant_id, x.qty::numeric, x.unit_price_minor, x.discount_minor, x.tax_minor, x.total_minor
       from jsonb_to_recordset($3::jsonb) as x(line int, variant_id uuid, qty text, unit_price_minor bigint,
         discount_minor bigint, tax_minor bigint, total_minor bigint)`,
    [
      tenantId,
      docId,
      JSON.stringify(
        lines.map((l, i) => ({
          line: i + 1,
          variant_id: l.variantId,
          qty: l.qty,
          unit_price_minor: l.unitPriceMinor,
          discount_minor: l.discountMinor,
          tax_minor: l.taxMinor,
          total_minor: l.totalMinor,
        })),
      ),
    ],
  );
}
