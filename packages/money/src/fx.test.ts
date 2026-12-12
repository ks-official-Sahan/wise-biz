import { describe, expect, it } from "vitest";

import { MoneyArgumentError } from "./errors.ts";
import { convert } from "./fx.ts";
import { money } from "./money.ts";

describe("convert", () => {
  it("turns foreign cash into the sale currency at a decimal rate", () => {
    // USD 20.00 at 301.25 LKR per USD = LKR 6,025.00
    expect(convert(money(2000, "USD"), "LKR", "301.25")).toEqual(money(602_500, "LKR"));
    // USD 0.01 at 301.255 = 3.01255 LKR cents, rounded down
    expect(convert(money(1, "USD"), "LKR", "301.255")).toEqual(money(301, "LKR"));
  });

  it("scales between currencies with different minor units", () => {
    // USD 10.00 at 150.5 JPY per USD = JPY 1,505
    expect(convert(money(1000, "USD"), "JPY", "150.5")).toEqual(money(1505, "JPY"));
    // JPY 1,000 at 0.0066 USD per JPY = USD 6.60
    expect(convert(money(1000, "JPY"), "USD", "0.0066")).toEqual(money(660, "USD"));
    // KWD 1.000 at 3.25 USD per KWD = USD 3.25
    expect(convert(money(1000, "KWD"), "USD", "3.25")).toEqual(money(325, "USD"));
  });

  it("takes a rate at full numeric(20,10) precision", () => {
    expect(convert(money(100, "EUR"), "USD", "9999999999.9999999999")).toEqual(
      money(999_999_999_999, "USD"),
    );
  });

  it("rejects a rate that is not a positive decimal", () => {
    for (const r of ["0", "0.000", "-1", "1e3", "", "1.", "abc"])
      expect(() => convert(money(100, "USD"), "LKR", r)).toThrow(MoneyArgumentError);
  });
});
