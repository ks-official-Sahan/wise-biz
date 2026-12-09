import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  addDays,
  ADVANCE_TARGETS,
  canTransition,
  layawayCancelFee,
  layawayMinDeposit,
  layawaySchedule,
  ORDER_STATUSES,
  refundOnCancel,
} from "../src/domain/order.ts";

describe("order status machine", () => {
  const legal: [string, string][] = [
    ["pending", "confirmed"],
    ["confirmed", "picking"],
    ["picking", "packed"],
    ["packed", "ready"],
    ["ready", "completed"],
    ["pending", "cancelled"],
    ["confirmed", "cancelled"],
    ["picking", "cancelled"],
    ["packed", "cancelled"],
    ["ready", "cancelled"],
  ];
  it.each(legal)("%s -> %s is legal", (from, to) => {
    expect(canTransition(from as never, to as never)).toBe(true);
  });

  it("every other pair is illegal", () => {
    const ok = new Set(legal.map(([a, b]) => `${a}>${b}`));
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        expect(canTransition(from, to), `${from}>${to}`).toBe(ok.has(`${from}>${to}`));
      }
    }
  });

  it("completed and cancelled are terminal", () => {
    for (const to of ORDER_STATUSES) {
      expect(canTransition("completed", to)).toBe(false);
      expect(canTransition("cancelled", to)).toBe(false);
    }
  });

  it("advance covers only the fulfilment steps", () => {
    expect([...ADVANCE_TARGETS]).toEqual(["picking", "packed", "ready"]);
  });
});

describe("layaway", () => {
  it("min deposit is the bps share of the total, rounded up", () => {
    expect(layawayMinDeposit(10_000, 2000)).toBe(2000);
    expect(layawayMinDeposit(9_999, 2000)).toBe(2000); // 1999.8
    expect(layawayMinDeposit(1, 2000)).toBe(1);
    expect(layawayMinDeposit(0, 2000)).toBe(0);
    expect(layawayMinDeposit(Number.MAX_SAFE_INTEGER, 10_000)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("cancel fee is half-up and capped at what was paid", () => {
    expect(layawayCancelFee(10_000, 1000, 10_000)).toBe(1000);
    expect(layawayCancelFee(10_005, 1000, 10_005)).toBe(1001); // 1000.5 -> 1001
    expect(layawayCancelFee(10_004, 1000, 10_004)).toBe(1000); // 1000.4 -> 1000
    expect(layawayCancelFee(10_000, 1000, 500)).toBe(500); // capped at paid
    expect(layawayCancelFee(10_000, 1000, 0)).toBe(0);
  });

  it("refund on cancel: standard returns all, layaway keeps the fee", () => {
    expect(
      refundOnCancel({ kind: "standard", totalMinor: 10_000, paidMinor: 4000, feeBps: 1000 }),
    ).toBe(4000);
    expect(
      refundOnCancel({ kind: "layaway", totalMinor: 10_000, paidMinor: 4000, feeBps: 1000 }),
    ).toBe(3000);
    expect(
      refundOnCancel({ kind: "layaway", totalMinor: 10_000, paidMinor: 500, feeBps: 1000 }),
    ).toBe(0);
    expect(
      refundOnCancel({ kind: "layaway", totalMinor: 10_000, paidMinor: 0, feeBps: 1000 }),
    ).toBe(0);
  });

  it("schedule splits evenly, the remainder lands on the last instalment", () => {
    expect(
      layawaySchedule({
        totalMinor: 10_000,
        depositMinor: 2000,
        instalments: 3,
        maxDays: 90,
        startOn: "2026-01-01",
      }),
    ).toEqual([
      { seq: 1, dueOn: "2026-01-31", amountMinor: 2666 },
      { seq: 2, dueOn: "2026-03-02", amountMinor: 2666 },
      { seq: 3, dueOn: "2026-04-01", amountMinor: 2668 },
    ]);
  });

  it("schedule is empty when the deposit covers the total, and never exceeds the balance in instalments", () => {
    expect(
      layawaySchedule({
        totalMinor: 500,
        depositMinor: 500,
        instalments: 3,
        maxDays: 90,
        startOn: "2026-01-01",
      }),
    ).toEqual([]);
    expect(
      layawaySchedule({
        totalMinor: 502,
        depositMinor: 500,
        instalments: 3,
        maxDays: 90,
        startOn: "2026-01-01",
      }),
    ).toEqual([
      { seq: 1, dueOn: "2026-02-15", amountMinor: 1 },
      { seq: 2, dueOn: "2026-04-01", amountMinor: 1 },
    ]);
  });

  it("property: amounts sum to total - deposit, all positive, last due day = maxDays", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000_000 }),
        fc.integer({ min: 1, max: 24 }),
        fc.integer({ min: 1, max: 365 }),
        (balance, n, days) => {
          const s = layawaySchedule({
            totalMinor: balance + 7,
            depositMinor: 7,
            instalments: n,
            maxDays: days,
            startOn: "2026-01-01",
          });
          expect(s.reduce((a, r) => a + r.amountMinor, 0)).toBe(balance);
          expect(s.every((r) => r.amountMinor >= 1)).toBe(true);
          expect(s.at(-1)?.dueOn).toBe(addDays("2026-01-01", days));
        },
      ),
    );
  });
});

describe("addDays", () => {
  it("rolls over months and years", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-02-27", 2)).toBe("2026-03-01");
    expect(addDays("2026-01-01", 14)).toBe("2026-01-15");
  });
});
