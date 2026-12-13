import { encodeEscPos } from "@wise-biz/receipt";
import { describe, expect, it } from "vitest";

import { zReportDoc } from "../src/features/shift/model/z-print.ts";

import type { CloseResult } from "../src/features/shift/model/shift.ts";

const closed: CloseResult = {
  report: {
    shift: {
      id: "019a0000-0000-7000-8000-000000000001",
      openedAt: Date.UTC(2026, 11, 13, 3, 0),
      businessDate: "2026-12-13",
      currency: "USD",
      openingFloatMinor: 10000,
    },
    salesCount: 3,
    salesMinor: 5955,
    returnsCount: 1,
    returnsMinor: 1985,
    voidedCount: 1,
    byTender: { cash: 3470, card: 500 },
    cashSalesMinor: 5455,
    cashRefundsMinor: 1985,
    payInMinor: 500,
    payOutMinor: 200,
    floatAddedMinor: 0,
    dropsMinor: 1000,
    changeToPointsMinor: 0,
    expectedCashMinor: 12770,
    foreignCash: [{ currency: "EUR", salesMinor: 2000, voidedMinor: 500 }],
  },
  countedMinor: 12520,
  varianceMinor: -250,
};

/** The ESC/POS job as text. Control bytes stay in; the printed words are contiguous. */
const printed = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes);

describe("Z-report print", () => {
  const doc = zReportDoc(closed, {
    currency: "USD",
    locale: "en-US",
    store: "Front counter",
    operator: "Ana",
    at: "2026-12-13T12:00:00.000Z",
  });
  const text = printed(encodeEscPos(doc, { width: 80 }));

  it("prints the shift totals, the drawer walk and the shortage, each on its own line", () => {
    for (const line of [
      "Z-report",
      "Sales (3)",
      "59.55",
      "Returns (1)",
      "Voided sales: 1",
      "Net cash",
      "34.70",
      "Net card",
      "Opening float",
      "100.00",
      "Pay in",
      "Pay out",
      "Drops",
      "Expected cash",
      "127.70",
      "Counted cash",
      "125.20",
      "Short",
      "2.50",
      "Foreign cash EUR",
      "15.00",
    ])
      expect(text).toContain(line);
  });

  it("never opens the cash drawer", () => {
    expect(doc.openDrawer).not.toBe(true);
  });

  it("says over, not short, when the drawer holds more", () => {
    const over = zReportDoc(
      { ...closed, countedMinor: 13000, varianceMinor: 230 },
      { currency: "USD", locale: "en-US", store: "Front counter", at: "2026-12-13T12:00:00.000Z" },
    );
    const t = printed(encodeEscPos(over, { width: 58 }));
    expect(t).toContain("Over");
    expect(t).toContain("2.30");
    expect(t).not.toContain("Short");
  });
});
