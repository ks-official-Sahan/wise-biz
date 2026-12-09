import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { earnPoints, earnPointsForLines, effectiveBps, lineEarnBps } from "../src/domain/index.ts";

import type { EarnRule } from "../src/domain/index.ts";

const T = Date.UTC(2026, 2, 1, 10);
const rule = (
  kind: "category" | "promotion",
  targetId: string,
  multiplierBps: number,
  over: Partial<EarnRule> = {},
): EarnRule => ({ kind, targetId, multiplierBps, startsAt: null, endsAt: null, ...over });

describe("lineEarnBps", () => {
  it("is the base rate with no rules, no match or no categories", () => {
    expect(lineEarnBps([], [], [], T)).toBe(10_000);
    expect(lineEarnBps(["c1"], [rule("category", "c2", 30_000)], [], T)).toBe(10_000);
  });
  it("takes the highest of category and promotion rules: no stacking", () => {
    const rules = [
      rule("category", "c1", 20_000),
      rule("category", "c2", 30_000),
      rule("promotion", "p1", 25_000),
    ];
    expect(lineEarnBps(["c1"], rules, [], T)).toBe(20_000);
    expect(lineEarnBps(["c1", "c2"], rules, [], T)).toBe(30_000);
    expect(lineEarnBps(["c1"], rules, ["p1"], T)).toBe(25_000);
    expect(lineEarnBps(["c1", "c2"], rules, ["p1"], T)).toBe(30_000);
  });
  it("a promotion rule applies to every line even with no category", () => {
    expect(lineEarnBps([], [rule("promotion", "p1", 15_000)], ["p1", "p9"], T)).toBe(15_000);
  });
  it("a category rule never matches a promotion id and vice versa", () => {
    expect(lineEarnBps(["x"], [rule("promotion", "x", 20_000)], [], T)).toBe(10_000);
    expect(lineEarnBps([], [rule("category", "x", 20_000)], ["x"], T)).toBe(10_000);
  });
  it("honours the window: start inclusive, end exclusive", () => {
    const r = rule("category", "c", 20_000, { startsAt: T, endsAt: T + 1000 });
    expect(lineEarnBps(["c"], [r], [], T - 1)).toBe(10_000);
    expect(lineEarnBps(["c"], [r], [], T)).toBe(20_000);
    expect(lineEarnBps(["c"], [r], [], T + 999)).toBe(20_000);
    expect(lineEarnBps(["c"], [r], [], T + 1000)).toBe(10_000);
  });
  it("a multiplier below base never lowers the rate under 10000", () => {
    expect(lineEarnBps(["c"], [rule("category", "c", 5000)], [], T)).toBe(10_000);
  });
});

describe("earnPointsForLines", () => {
  it("literal: category line at 2x, base line, tier 1.5x", () => {
    // (1000*20000 + 500*10000) * 15000 / (1e8 * 1) = 25_000_000 * 15000 / 1e8 = 3750
    expect(
      earnPointsForLines(
        [
          { netMinor: 1000, bps: 20_000 },
          { netMinor: 500, bps: 10_000 },
        ],
        15_000,
        1,
      ),
    ).toBe(3750);
  });
  it("floors once over the sum, not per line", () => {
    // 99 + 99 at 10000, rate 100: per-line floor would be 0; sum floor = floor(198/100) = 1
    expect(
      earnPointsForLines(
        [
          { netMinor: 99, bps: 10_000 },
          { netMinor: 99, bps: 10_000 },
        ],
        10_000,
        100,
      ),
    ).toBe(1);
  });
  it("is exact for huge sales and rejects bad input", () => {
    expect(
      earnPointsForLines([{ netMinor: Number.MAX_SAFE_INTEGER, bps: 100_000 }], 10_000, 1),
    ).toBe(Number.MAX_SAFE_INTEGER * 10);
    expect(() => earnPointsForLines([{ netMinor: 1.5, bps: 10_000 }], 10_000, 1)).toThrow(
      RangeError,
    );
    expect(() => earnPointsForLines([{ netMinor: 1, bps: 0 }], 10_000, 1)).toThrow(RangeError);
    expect(earnPointsForLines([], 10_000, 1)).toBe(0);
  });
  it("a negative (discount) line reduces the earn; the total never goes below 0", () => {
    expect(
      earnPointsForLines(
        [
          { netMinor: 1000, bps: 20_000 },
          { netMinor: -300, bps: 10_000 },
        ],
        10_000,
        100,
      ),
    ).toBe(17);
    expect(earnPointsForLines([{ netMinor: -500, bps: 10_000 }], 10_000, 1)).toBe(0);
    expect(effectiveBps([{ netMinor: -500, bps: 20_000 }])).toBe(10_000);
    // mixed signs stay inside the rule range (sale_postings.earn_bps CHECK)
    expect(
      effectiveBps([
        { netMinor: 1000, bps: 10_000 },
        { netMinor: -400, bps: 20_000 },
      ]),
    ).toBe(10_000);
    expect(
      effectiveBps([
        { netMinor: 1000, bps: 100_000 },
        { netMinor: -900, bps: 10_000 },
      ]),
    ).toBe(100_000);
  });
  it("property: all-base equals the old formula", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -1_000_000, max: 10_000_000 }), { maxLength: 10 }),
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 1, max: 10_000 }),
        (nets, tier, per) => {
          const sum = Math.max(
            0,
            nets.reduce((a, b) => a + b, 0),
          );
          expect(
            earnPointsForLines(
              nets.map((netMinor) => ({ netMinor, bps: 10_000 })),
              tier,
              per,
            ),
          ).toBe(earnPoints(sum, tier, per));
        },
      ),
    );
  });
  it("property: raising any rule multiplier never lowers points", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            netMinor: fc.integer({ min: 0, max: 1_000_000 }),
            cats: fc.subarray(["a", "b", "c"]),
          }),
          { maxLength: 6 },
        ),
        fc.array(fc.integer({ min: 10_000, max: 100_000 }), { minLength: 3, maxLength: 3 }),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 0, max: 90_000 }),
        (lines, bpsList, which, bump) => {
          const mk = (b: number[]) =>
            ["a", "b", "c"].map((id, i) => rule("category", id, b[i] ?? 10_000));
          const calc = (b: number[]) =>
            earnPointsForLines(
              lines.map((l) => ({ netMinor: l.netMinor, bps: lineEarnBps(l.cats, mk(b), [], T) })),
              10_000,
              100,
            );
          const raised = bpsList.map((x, i) => (i === which ? Math.min(100_000, x + bump) : x));
          expect(calc(raised)).toBeGreaterThanOrEqual(calc(bpsList));
        },
      ),
    );
  });
});

describe("effectiveBps", () => {
  it("is the net-weighted rate, 10000 for an empty or zero sale", () => {
    expect(effectiveBps([])).toBe(10_000);
    expect(effectiveBps([{ netMinor: 0, bps: 30_000 }])).toBe(10_000);
    expect(
      effectiveBps([
        { netMinor: 1000, bps: 20_000 },
        { netMinor: 1000, bps: 10_000 },
      ]),
    ).toBe(15_000);
  });
});
