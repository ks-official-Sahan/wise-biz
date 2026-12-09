import { describe, expect, it } from "vitest";

import {
  EARN_RULE_FORM_EMPTY,
  REWARD_FORM_EMPTY,
  buildEarnRule,
  leaderboardPath,
  recentMonths,
  multiplierText,
  multiplierToBps,
  localToIso,
  isoToLocal,
  SETTINGS_FORM_EMPTY,
  bpsToPercent,
  buildReward,
  buildSettings,
  buildTier,
  flagText,
  percentToBps,
  pointsValueText,
  redemptionTime,
  rewardForm,
  settingsForm,
} from "./loyalty.ts";

/** Operator-point fields as the API returns them by default. */
const OPERATOR_VIEW = {
  operatorPointsEnabled: false,
  operatorMinorPerPoint: 100,
  upsellLineThreshold: 5,
  upsellBonusPoints: 0,
  lowVoidBonusPoints: 0,
  lowVoidMaxBps: 200,
};

describe("percentToBps and bpsToPercent", () => {
  it("converts whole and fractional percentages to basis points", () => {
    expect(percentToBps("50")).toBe(5000);
    expect(percentToBps("12.5")).toBe(1250);
    expect(percentToBps("0")).toBe(0);
  });

  it("returns null for more than 100 percent, negatives, extra decimals and non-numbers", () => {
    expect(percentToBps("100.01")).toBeNull();
    expect(percentToBps("-1")).toBeNull();
    expect(percentToBps("1.234")).toBeNull();
    expect(percentToBps("abc")).toBeNull();
  });

  it("shows basis points as a plain percentage", () => {
    expect(bpsToPercent(5000)).toBe("50");
    expect(bpsToPercent(1250)).toBe("12.5");
  });
});

describe("flagText", () => {
  it("names every flag in plain words, including no_customer", () => {
    expect(flagText("no_customer")).toBe("No customer on the sale");
    expect(flagText("over_cap")).toBe("Over the offline cap");
  });

  it("falls back to the raw flag name for an unknown flag", () => {
    expect(flagText("future_flag")).toBe("future flag");
  });
});

describe("redemptionTime", () => {
  it("reads the millisecond time from the UUIDv7 prefix", () => {
    // 0x018f0000_0000 ms = 1_700_...; the id prefix is the time, so no server field is needed.
    expect(redemptionTime("018f0e4c-0000-7000-8000-000000000001").toISOString()).toBe(
      new Date(0x018f0e4c_0000).toISOString(),
    );
  });
});

describe("pointsValueText", () => {
  it("formats points times the point value as money", () => {
    // 250 points at 1 minor unit each, LKR has 2 decimals: 2.50
    expect(pointsValueText(250, 1, "LKR")).toContain("2.50");
  });
});

describe("buildSettings", () => {
  const ok = {
    ...SETTINGS_FORM_EMPTY,
    currency: "LKR",
    earnMinorPerPoint: "100",
    pointValueMinor: "1",
    offlineCapPercent: "50",
    pendingTtlMinutes: "1440",
  };

  it("builds the PUT body with bps and null for blank optional fields", () => {
    const r = buildSettings(ok);
    expect(r).toEqual({
      ok: true,
      body: {
        enabled: false,
        currency: "LKR",
        earnMinorPerPoint: 100,
        pointValueMinor: 1,
        expiryMonths: null,
        offlineCapBps: 5000,
        offlineCapMaxMinor: null,
        pendingTtlMinutes: 1440,
        operatorPointsEnabled: false,
        operatorMinorPerPoint: 100,
        upsellLineThreshold: 5,
        upsellBonusPoints: 0,
        lowVoidBonusPoints: 0,
        lowVoidMaxBps: 200,
      },
    });
  });

  it("reports each invalid field by its API path", () => {
    const r = buildSettings({
      ...ok,
      earnMinorPerPoint: "0",
      expiryMonths: "121",
      currency: "lkr1",
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect([...r.errors.keys()].sort()).toEqual(["currency", "earnMinorPerPoint", "expiryMonths"]);
  });

  it("parses the offline cap maximum as money", () => {
    const r = buildSettings({ ...ok, offlineCapMax: "1,500.00" });
    expect(r.ok && r.body.offlineCapMaxMinor).toBe(150000);
  });
});

describe("buildTier", () => {
  it("turns the multiplier percentage into bps", () => {
    expect(
      buildTier({ name: "Gold", rank: "2", minLifetimePoints: "500", multiplierPercent: "150" }),
    ).toEqual({
      ok: true,
      body: { name: "Gold", rank: 2, minLifetimePoints: 500, multiplierBps: 15000 },
    });
  });

  it("requires a name and a non-zero multiplier", () => {
    const r = buildTier({ name: " ", rank: "0", minLifetimePoints: "0", multiplierPercent: "0" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect([...r.errors.keys()].sort()).toEqual(["multiplierPercent", "name"]);
  });
});

describe("buildReward", () => {
  it("parses the value as money and keeps the currency", () => {
    expect(
      buildReward(
        { ...REWARD_FORM_EMPTY, name: "Coffee", costPoints: "100", value: "5.00" },
        "LKR",
      ),
    ).toEqual({
      ok: true,
      body: { name: "Coffee", costPoints: 100, valueMinor: 500, currency: "LKR", active: true },
    });
  });

  it("rejects a zero cost and a missing value", () => {
    const r = buildReward(
      { ...REWARD_FORM_EMPTY, name: "Coffee", costPoints: "0", value: "" },
      "LKR",
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect([...r.errors.keys()].sort()).toEqual(["costPoints", "value"]);
  });
});

describe("settingsForm", () => {
  it("prefills the form from a stored program with bps shown as percent", () => {
    const f = settingsForm({
      enabled: true,
      currency: "LKR",
      earnMinorPerPoint: 100,
      pointValueMinor: 1,
      expiryMonths: null,
      offlineCapBps: 2500,
      offlineCapMaxMinor: null,
      pendingTtlMinutes: 60,
      ...OPERATOR_VIEW,
      version: 3,
    });
    expect(f.offlineCapPercent).toBe("25");
    expect(f.expiryMonths).toBe("");
    expect(f.enabled).toBe(true);
  });

  it("shows the operator-point fields, with the void cap as a percentage", () => {
    const f = settingsForm({
      enabled: true,
      currency: "LKR",
      earnMinorPerPoint: 100,
      pointValueMinor: 1,
      expiryMonths: null,
      offlineCapBps: 5000,
      offlineCapMaxMinor: null,
      pendingTtlMinutes: 60,
      ...OPERATOR_VIEW,
      operatorPointsEnabled: true,
      operatorMinorPerPoint: 50,
      lowVoidMaxBps: 250,
      version: 3,
    });
    expect(f.operatorPointsEnabled).toBe(true);
    expect(f.operatorMinorPerPoint).toBe("50");
    expect(f.lowVoidMaxPercent).toBe("2.5");
  });
});

describe("operator-point settings", () => {
  const ok = { ...SETTINGS_FORM_EMPTY, currency: "LKR" };

  it("sends the operator fields on every save, so a PUT never resets them", () => {
    const r = buildSettings(ok);
    expect(r.ok && r.body).toMatchObject({
      operatorPointsEnabled: false,
      operatorMinorPerPoint: 100,
      upsellLineThreshold: 5,
      upsellBonusPoints: 0,
      lowVoidBonusPoints: 0,
      lowVoidMaxBps: 200,
    });
  });

  it("converts the void cap percentage to basis points", () => {
    const r = buildSettings({ ...ok, lowVoidMaxPercent: "12.5" });
    expect(r.ok && r.body.lowVoidMaxBps).toBe(1250);
  });

  it("reports bad operator fields by their API path", () => {
    const r = buildSettings({
      ...ok,
      operatorMinorPerPoint: "0",
      upsellLineThreshold: "",
      upsellBonusPoints: "-1",
      lowVoidBonusPoints: "1.5",
      lowVoidMaxPercent: "101",
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect([...r.errors.keys()].sort()).toEqual([
      "lowVoidBonusPoints",
      "lowVoidMaxBps",
      "operatorMinorPerPoint",
      "upsellBonusPoints",
      "upsellLineThreshold",
    ]);
  });

  it("allows zero bonus points, which turns a bonus off", () => {
    const r = buildSettings({ ...ok, upsellBonusPoints: "0", lowVoidBonusPoints: "0" });
    expect(r.ok).toBe(true);
  });
});

describe("recentMonths and leaderboardPath", () => {
  it("lists the UTC month and the months before it, newest first, across a year end", () => {
    const months = recentMonths(new Date("2026-01-15T12:00:00Z"), 3).map((m) => m.value);
    expect(months).toEqual(["2026-01", "2025-12", "2025-11"]);
  });

  it("uses the UTC month, not the local one, at the turn of the month", () => {
    // 23:30 UTC on 31 March is already 1 April in UTC+5:30, but the API month is UTC.
    const months = recentMonths(new Date("2026-03-31T23:30:00Z"), 1).map((m) => m.value);
    expect(months).toEqual(["2026-03"]);
  });

  it("builds the leaderboard query with branch and month", () => {
    expect(leaderboardPath("0190f0a0-0000-7000-8000-000000000001", "2026-03")).toBe(
      "/v1/loyalty/operators/leaderboard?branchId=0190f0a0-0000-7000-8000-000000000001&month=2026-03",
    );
  });
});

describe("money text on edit", () => {
  // Above 2^53 / 100 a float division rounds the last digits; the text must stay exact.
  it("keeps the offline cap exact when re-shown", () => {
    const f = settingsForm({
      enabled: true,
      currency: "LKR",
      earnMinorPerPoint: 100,
      pointValueMinor: 1,
      expiryMonths: null,
      offlineCapBps: 2500,
      offlineCapMaxMinor: 9007199254740901,
      pendingTtlMinutes: 60,
      ...OPERATOR_VIEW,
      version: 3,
    });
    expect(f.offlineCapMax).toBe("90071992547409.01");
  });

  it("keeps a reward value exact when re-shown", () => {
    const f = rewardForm({
      id: "0190f0a0-0000-7000-8000-000000000001",
      name: "Voucher",
      costPoints: 10,
      valueMinor: 9007199254740901,
      currency: "LKR",
      active: true,
      version: 1,
    });
    expect(f.value).toBe("90071992547409.01");
  });
});

describe("earn rule multipliers", () => {
  it("shows basis points as a multiplier label", () => {
    expect(multiplierText(10_000)).toBe("1×");
    expect(multiplierText(20_000)).toBe("2×");
    expect(multiplierText(12_550)).toBe("1.255×");
  });

  it("parses multiplier text to basis points from 1× to 10× only", () => {
    expect(multiplierToBps("2")).toBe(20_000);
    expect(multiplierToBps("1.5")).toBe(15_000);
    expect(multiplierToBps("0.99")).toBeNull();
    expect(multiplierToBps("10.01")).toBeNull();
    expect(multiplierToBps("1.23456")).toBeNull();
    expect(multiplierToBps("x")).toBeNull();
  });
});

describe("earn rule windows", () => {
  it("treats blank as no instant and rejects non-dates", () => {
    expect(localToIso("")).toBeNull();
    expect(localToIso("not a date")).toBeNull();
    expect(isoToLocal(null)).toBe("");
  });

  it("keeps a stored window when its text is unchanged", () => {
    const original = {
      id: "0190f2a0-0000-7000-8000-000000000001",
      kind: "category" as const,
      targetId: "0190f2a0-0000-7000-8000-000000000002",
      multiplierBps: 15_000,
      startsAt: "2026-01-01T00:00:30.000Z",
      endsAt: null,
      active: true,
      version: 3,
    };
    const f = {
      ...EARN_RULE_FORM_EMPTY,
      targetId: original.targetId,
      startsAt: isoToLocal(original.startsAt),
    };
    const built = buildEarnRule(f, original);
    expect(built.ok && built.body.startsAt).toBe(original.startsAt);
  });

  it("rejects an end that is not after the start, and a missing target", () => {
    const bad = buildEarnRule({
      ...EARN_RULE_FORM_EMPTY,
      targetId: "0190f2a0-0000-7000-8000-000000000002",
      startsAt: "2026-02-01T10:00",
      endsAt: "2026-01-01T10:00",
    });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.errors.get("endsAt")).toBeTruthy();
    const noTarget = buildEarnRule(EARN_RULE_FORM_EMPTY);
    expect(!noTarget.ok && noTarget.errors.has("targetId")).toBe(true);
  });
});
