import { Uuid7 } from "@wise-biz/contracts";
import { isUuidv7 } from "@wise-biz/ids";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { expireSourceId, expiryFor } from "../src/ctx.ts";
import {
  carryLots,
  earnPoints,
  expiryNeed,
  offlineCap,
  postHocPoints,
  reversalTarget,
  tierFor,
} from "../src/domain/index.ts";

describe("earnPoints", () => {
  it("floors spend / rate with the tier multiplier", () => {
    expect(earnPoints(10_000, 10_000, 100)).toBe(100);
    expect(earnPoints(10_099, 10_000, 100)).toBe(100);
    expect(earnPoints(10_000, 15_000, 100)).toBe(150);
    expect(earnPoints(99, 10_000, 100)).toBe(0);
    expect(earnPoints(0, 10_000, 100)).toBe(0);
  });
  it("is exact for large sales", () => {
    expect(earnPoints(Number.MAX_SAFE_INTEGER, 10_000, 1)).toBe(Number.MAX_SAFE_INTEGER);
  });
  it("rejects bad inputs", () => {
    expect(() => earnPoints(-1, 10_000, 100)).toThrow(RangeError);
    expect(() => earnPoints(1.5, 10_000, 100)).toThrow(RangeError);
    expect(() => earnPoints(1, 0, 100)).toThrow(RangeError);
    expect(() => earnPoints(1, 10_000, 0)).toThrow(RangeError);
  });
});

describe("reversalTarget", () => {
  it("is proportional with a floor", () => {
    expect(reversalTarget(100, 5_000, 10_000)).toBe(50);
    expect(reversalTarget(100, 1, 10_000)).toBe(0);
    expect(reversalTarget(100, 10_000, 10_000)).toBe(100);
  });
  it("caps at the base and handles a zero base", () => {
    expect(reversalTarget(100, 99_999, 10_000)).toBe(100);
    expect(reversalTarget(0, 5, 10)).toBe(0);
    expect(reversalTarget(5, 5, 0)).toBe(0);
  });
  it("cumulative target is monotone, bounded by earned, and equals earned at full refund (any split, any order)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        fc.array(fc.integer({ min: 1, max: 500_000 }), { minLength: 1, maxLength: 12 }),
        (base, earned, refunds) => {
          let cum = 0;
          let reversed = 0;
          for (const r of refunds) {
            cum += r;
            const target = reversalTarget(earned, cum, base);
            expect(target).toBeGreaterThanOrEqual(reversed);
            expect(target).toBeLessThanOrEqual(earned);
            reversed = target;
          }
          expect(reversalTarget(earned, Math.max(cum, base), base)).toBe(earned);
        },
      ),
    );
  });
});

describe("postHocPoints", () => {
  it("rounds up", () => {
    expect(postHocPoints(1_000, 10)).toBe(100);
    expect(postHocPoints(1_001, 10)).toBe(101);
    expect(postHocPoints(0, 10)).toBe(0);
    expect(() => postHocPoints(1, 0)).toThrow(RangeError);
  });
});

describe("tierFor", () => {
  const tiers = [
    { id: "m", rank: 0, minLifetimePoints: 0, multiplierBps: 10_000 },
    { id: "g", rank: 2, minLifetimePoints: 1_000, multiplierBps: 15_000 },
    { id: "s", rank: 1, minLifetimePoints: 500, multiplierBps: 12_000 },
  ];
  it("picks the highest rank reached, regardless of input order", () => {
    expect(tierFor(0, tiers)?.id).toBe("m");
    expect(tierFor(499, tiers)?.id).toBe("m");
    expect(tierFor(500, tiers)?.id).toBe("s");
    expect(tierFor(5_000, tiers)?.id).toBe("g");
  });
  it("is null with no tiers or below every threshold", () => {
    expect(tierFor(10, [])).toBeNull();
    expect(tierFor(-5, tiers)).toBeNull();
  });
});

describe("offlineCap", () => {
  const base = { bps: 5_000, maxMinor: null, pointValueMinor: 10, balance: 100, pending: 0 };
  it("allows the bps share of the balance", () => {
    expect(offlineCap(base)).toBe(50);
  });
  it("max (money, converted to points) binds when lower", () => {
    expect(offlineCap({ ...base, maxMinor: 300 })).toBe(30);
    expect(offlineCap({ ...base, maxMinor: 100_000 })).toBe(50);
  });
  it("subtracts pending, never below 0", () => {
    expect(offlineCap({ ...base, pending: 20 })).toBe(30);
    expect(offlineCap({ ...base, pending: 80 })).toBe(0);
  });
  it("treats debt as zero balance", () => {
    expect(offlineCap({ ...base, balance: -40 })).toBe(0);
  });
  it("100 balance, 50%: redeeming 60 is over, 40 is fine", () => {
    const allowed = offlineCap(base);
    expect(60 > allowed).toBe(true);
    expect(40 > allowed).toBe(false);
  });
});

describe("expiryNeed", () => {
  it("expires only credits beyond what was spent", () => {
    expect(expiryNeed({ expiredCredits: 100, debits: 30, alreadyExpired: 0, balance: 70 })).toBe(
      70,
    );
    expect(expiryNeed({ expiredCredits: 100, debits: 100, alreadyExpired: 0, balance: 0 })).toBe(0);
  });
  it("is idempotent once swept", () => {
    expect(expiryNeed({ expiredCredits: 100, debits: 30, alreadyExpired: 70, balance: 0 })).toBe(0);
  });
  it("never exceeds a positive balance and ignores debt", () => {
    expect(expiryNeed({ expiredCredits: 100, debits: 0, alreadyExpired: 0, balance: 40 })).toBe(40);
    expect(expiryNeed({ expiredCredits: 100, debits: 0, alreadyExpired: 0, balance: -5 })).toBe(0);
  });
});

describe("expiryFor month arithmetic", () => {
  const settings = (expiryMonths: number) =>
    ({ expiryMonths }) as unknown as Parameters<typeof expiryFor>[0];
  it("clamps the day to the last day of a shorter target month (non-leap)", () => {
    expect(expiryFor(settings(1), new Date("2027-01-31T10:00:00Z"))?.toISOString()).toBe(
      "2027-02-28T10:00:00.000Z",
    );
  });
  it("clamps to Feb 29 in a leap year", () => {
    expect(expiryFor(settings(1), new Date("2028-01-31T10:00:00Z"))?.toISOString()).toBe(
      "2028-02-29T10:00:00.000Z",
    );
  });
});

describe("expireSourceId", () => {
  it("is a UUIDv7 that passes the contract's Uuid7 schema (the ledger entry sourceId is validated as one)", () => {
    const id = expireSourceId("0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b", 140);
    expect(isUuidv7(id)).toBe(true);
    expect(expireSourceId("0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b", 141)).not.toBe(id);
    expect(Uuid7.safeParse(id).success).toBe(true);
  });
});

describe("carryLots", () => {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  it("takes consumed oldest-expiry first, nulls last, ties by id; drops empty lots", () => {
    const credits = [
      { id: "c", points: 50, expiresAt: null },
      { id: "b", points: 30, expiresAt: d("2027-02-01") },
      { id: "a", points: 20, expiresAt: d("2027-02-01") },
      { id: "z", points: 40, expiresAt: d("2027-01-01") },
    ];
    expect(carryLots(credits, 0)).toEqual([
      { originId: "z", points: 40, expiresAt: d("2027-01-01") },
      { originId: "a", points: 20, expiresAt: d("2027-02-01") },
      { originId: "b", points: 30, expiresAt: d("2027-02-01") },
      { originId: "c", points: 50, expiresAt: null },
    ]);
    // 40 (z) + 20 (a) + 5 of b consumed
    expect(carryLots(credits, 65)).toEqual([
      { originId: "b", points: 25, expiresAt: d("2027-02-01") },
      { originId: "c", points: 50, expiresAt: null },
    ]);
    expect(carryLots(credits, 90)).toEqual([{ originId: "c", points: 50, expiresAt: null }]);
  });
  it("returns nothing when consumed reaches or passes the total", () => {
    const credits = [{ id: "a", points: 10, expiresAt: null }];
    expect(carryLots(credits, 10)).toEqual([]);
    expect(carryLots(credits, 99)).toEqual([]);
    expect(carryLots([], 5)).toEqual([]);
  });
  it("sum of lots is max(0, total - consumed)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(fc.integer({ min: 1, max: 500 }), fc.option(fc.integer({ min: 0, max: 5 }))),
          { maxLength: 8 },
        ),
        fc.integer({ min: 0, max: 3000 }),
        (cs, consumed) => {
          const credits = cs.map(([points, e], i) => ({
            id: String(i).padStart(3, "0"),
            points,
            expiresAt: e === null ? null : new Date(2027, 0, 1 + e),
          }));
          const total = credits.reduce((s, c) => s + c.points, 0);
          const sum = carryLots(credits, consumed).reduce((s, l) => s + l.points, 0);
          expect(sum).toBe(Math.max(0, total - consumed));
        },
      ),
    );
  });
});
