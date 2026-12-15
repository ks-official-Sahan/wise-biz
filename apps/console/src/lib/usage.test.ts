import { describe, expect, it } from "vitest";

import { usageBar } from "./usage.ts";

describe("usageBar", () => {
  it("shows a capped counter as a percentage", () => {
    expect(usageBar({ key: "sales.max_per_month", used: 250, limit: 1000 })).toEqual({
      label: "Sales this month",
      text: "250 of 1,000",
      percent: 25,
      tone: "accent",
    });
  });
  it("warns from 80% and clamps over quota to 100", () => {
    expect(usageBar({ key: "sales.max_per_month", used: 800, limit: 1000 }).tone).toBe("warning");
    expect(usageBar({ key: "sales.max_per_month", used: 1200, limit: 1000 }).percent).toBe(100);
  });
  it("shows no bar when there is no cap", () => {
    expect(usageBar({ key: "terminal_days.max_per_month", used: 7, limit: null })).toMatchObject({
      text: "7 used",
      percent: null,
    });
  });
});
