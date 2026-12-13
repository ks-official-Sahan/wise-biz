import { describe, expect, it } from "vitest";

import { paymentCheck } from "./payment-check.ts";

describe("paymentCheck", () => {
  const left = 1_000_000;
  it("rechecks for 30 s after the shopper left for the gateway", () => {
    expect(paymentCheck(left, left + 1_000)).toBe("checking");
    expect(paymentCheck(left, left + 29_999)).toBe("checking");
  });
  it("then says the payment is late", () => {
    expect(paymentCheck(left, left + 30_000)).toBe("late");
    expect(paymentCheck(left, left + 29 * 60_000)).toBe("late");
  });
  it("ignores no marker, a stale one, a future one and garbage", () => {
    expect(paymentCheck(null, left)).toBe("idle");
    expect(paymentCheck(left, left + 31 * 60_000)).toBe("idle");
    expect(paymentCheck(left + 5, left)).toBe("idle");
    expect(paymentCheck(Number.NaN, left)).toBe("idle");
  });
});
