import { formatMinor } from "@wise-biz/receipt";

import type { CloseResult } from "./shift.ts";
import type { ReceiptBlock, ReceiptDoc } from "@wise-biz/receipt";

/**
 * The closed shift as a printable document: counts as text, money rows through the payments block so they line up
 * like a receipt. Foreign cash prints in its own currency. A report never opens the drawer.
 */
export function zReportDoc(
  closed: CloseResult,
  o: { currency: string; locale: string; store: string; operator?: string; at: string },
): ReceiptDoc {
  const r = closed.report;
  const v = closed.varianceMinor;
  const rows: { label: string; amountMinor: number }[] = [
    { label: `Sales (${String(r.salesCount)})`, amountMinor: r.salesMinor },
    { label: `Returns (${String(r.returnsCount)})`, amountMinor: r.returnsMinor },
    ...Object.entries(r.byTender).map(([k, m]) => ({ label: `Net ${k}`, amountMinor: m })),
    { label: "Opening float", amountMinor: r.shift.openingFloatMinor },
    { label: "Pay in", amountMinor: r.payInMinor },
    { label: "Pay out", amountMinor: r.payOutMinor },
    { label: "Float added", amountMinor: r.floatAddedMinor },
    { label: "Drops", amountMinor: r.dropsMinor },
    ...(r.changeToPointsMinor === 0
      ? []
      : [{ label: "Change kept as points", amountMinor: r.changeToPointsMinor }]),
    { label: "Expected cash", amountMinor: r.expectedCashMinor },
    { label: "Counted cash", amountMinor: closed.countedMinor },
    { label: v === 0 ? "Drawer matches" : v > 0 ? "Over" : "Short", amountMinor: Math.abs(v) },
  ];
  const foreign: ReceiptBlock[] = r.foreignCash.map((f) => ({
    type: "text",
    text: `Foreign cash ${f.currency}: ${formatMinor(f.salesMinor - f.voidedMinor, f.currency, o.locale)}`,
  }));
  return {
    currency: o.currency,
    locale: o.locale,
    number: "Z-report",
    at: o.at,
    operator: o.operator,
    store: { name: o.store },
    lines: [],
    subtotalMinor: 0,
    discountMinor: 0,
    taxes: [],
    totalMinor: 0,
    tenders: rows,
    changeMinor: 0,
    blocks: [
      { type: "business" },
      { type: "sale-info" },
      { type: "lines" },
      { type: "text", text: `Voided sales: ${String(r.voidedCount)}` },
      { type: "payments" },
      ...foreign,
    ],
  };
}
