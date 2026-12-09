import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { operatorSalePoints, operatorScore, rankRows } from "../src/domain/index.ts";

const R = { minorPerPoint: 100, upsellLineThreshold: 3, upsellBonusPoints: 5 };
const L = { lowVoidBonusPoints: 50, lowVoidMaxBps: 500 };

describe("operatorSalePoints", () => {
  it("floors net / minorPerPoint", () => {
    expect(operatorSalePoints(999, 1, R)).toBe(9);
    expect(operatorSalePoints(1000, 2, R)).toBe(10);
    expect(operatorSalePoints(99, 1, R)).toBe(0);
  });
  it("adds the upsell bonus at or above the line threshold", () => {
    expect(operatorSalePoints(1000, 3, R)).toBe(15);
    expect(operatorSalePoints(1000, 2, R)).toBe(10);
  });
  it("clamps to int4 max so the insert never overflows", () => {
    expect(
      operatorSalePoints(Number.MAX_SAFE_INTEGER, 9, {
        minorPerPoint: 1,
        upsellLineThreshold: 1,
        upsellBonusPoints: 5,
      }),
    ).toBe(2_147_483_647);
  });

  it("clamps a negative net to 0 and rejects bad input", () => {
    expect(operatorSalePoints(-500, 1, R)).toBe(0);
    expect(() => operatorSalePoints(1.5, 1, R)).toThrow(RangeError);
    expect(() => operatorSalePoints(1, 1, { ...R, minorPerPoint: 0 })).toThrow(RangeError);
  });
});

describe("operatorScore", () => {
  it("adds the bonus only when sales > 0 and void rate <= cap (inclusive)", () => {
    expect(operatorScore(200, 20, 1, L)).toBe(250); // 500 bps exactly
    expect(operatorScore(200, 20, 2, L)).toBe(200); // 1000 bps
    expect(operatorScore(200, 0, 0, L)).toBe(200); // no sales: no bonus
    expect(operatorScore(0, 10, 0, L)).toBe(50);
  });
  it("property: voids never reduce points; bonus iff rate <= cap", () => {
    const n = fc.integer({ min: 0, max: 10_000 });
    fc.assert(
      fc.property(
        n,
        n,
        n,
        fc.integer({ min: 0, max: 10_000 }),
        n,
        (pts, sales, voids, cap, bonus) => {
          const r = { lowVoidBonusPoints: bonus, lowVoidMaxBps: cap };
          const s = operatorScore(pts, sales, voids, r);
          expect(s).toBeGreaterThanOrEqual(pts);
          const eligible = sales > 0 && (voids / sales) * 10_000 <= cap + 1e-9;
          if (s > pts) expect(eligible).toBe(true);
          if (sales > 0 && voids * 10_000 > cap * sales) expect(s).toBe(pts);
          // one more void never lowers the base
          expect(operatorScore(pts, sales, voids + 1, r)).toBeGreaterThanOrEqual(pts);
        },
      ),
    );
  });
});

describe("rankRows", () => {
  it("competition ranks, ties share", () => {
    expect(
      rankRows([{ points: 9 }, { points: 5 }, { points: 5 }, { points: 1 }]).map((r) => r.rank),
    ).toEqual([1, 2, 2, 4]);
    expect(rankRows([])).toEqual([]);
  });
});
