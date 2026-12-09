import { describe, expect, it } from "vitest";

import { offlineCap } from "./offline-cap.ts";

describe("offlineCap (contract)", () => {
  it("balance 1000, 20%, max 5000 minor at 10 per point, 50 pending -> 150", () => {
    expect(
      offlineCap({ bps: 2_000, maxMinor: 5_000, pointValueMinor: 10, balance: 1_000, pending: 50 }),
    ).toBe(150);
  });
});
