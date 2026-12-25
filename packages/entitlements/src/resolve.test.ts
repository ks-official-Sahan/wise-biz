import { describe, expect, it } from "vitest";

import { FEATURE_KEYS, resolveEntitlements } from "./index.ts";

import type { Grant, PlanFeature } from "./index.ts";

const NOW = Date.parse("2026-12-15T00:00:00Z");
const DAY = 86_400_000;

const growth: PlanFeature[] = [
  { key: "loyalty", enabled: true },
  { key: "storefront", enabled: true },
  { key: "terminals.max", enabled: true, limit: 20 },
  { key: "mcp.store", enabled: false },
];
const grant = (g: Partial<Grant> & Pick<Grant, "key">): Grant => ({
  enabled: true,
  startsAt: NOW - DAY,
  endsAt: NOW + DAY,
  ...g,
});

describe("resolveEntitlements", () => {
  it("plan only: enabled flags and limits come through, unlisted keys are off", () => {
    const r = resolveEntitlements({ planFeatures: growth, grants: [], status: "active", now: NOW });
    expect(r.state).toBe("normal");
    expect(r.features.get("loyalty")).toEqual({ enabled: true });
    expect(r.features.get("terminals.max")).toEqual({ enabled: true, limit: 20 });
    expect(r.features.get("mcp.store")?.enabled).toBe(false);
    expect(r.features.get("sso")).toBeUndefined();
  });

  it("a grant wins over the plan value, including turning a flag on and raising a limit", () => {
    const r = resolveEntitlements({
      planFeatures: growth,
      grants: [
        grant({ key: "mcp.store" }),
        grant({ key: "terminals.max", limit: "unlimited" }),
        grant({ key: "loyalty", enabled: false }),
      ],
      status: "active",
      now: NOW,
    });
    expect(r.features.get("mcp.store")?.enabled).toBe(true);
    expect(r.features.get("terminals.max")).toEqual({ enabled: true, limit: "unlimited" });
    expect(r.features.get("loyalty")?.enabled).toBe(false);
  });

  it("ignores grants that are expired or not started yet (ends_at exclusive)", () => {
    const r = resolveEntitlements({
      planFeatures: growth,
      grants: [
        grant({ key: "mcp.store", endsAt: NOW }),
        grant({ key: "sso", startsAt: NOW + 1, endsAt: NOW + DAY }),
      ],
      status: "active",
      now: NOW,
    });
    expect(r.features.get("mcp.store")?.enabled).toBe(false);
    expect(r.features.get("sso")).toBeUndefined();
  });

  it("a grant with no end date never expires", () => {
    const r = resolveEntitlements({
      planFeatures: [],
      grants: [grant({ key: "sso", endsAt: null })],
      status: "active",
      now: NOW,
    });
    expect(r.features.get("sso")?.enabled).toBe(true);
  });

  it("the latest-starting active grant wins when several cover one key", () => {
    const r = resolveEntitlements({
      planFeatures: [],
      grants: [
        grant({ key: "terminals.max", limit: 5, startsAt: NOW - 2 * DAY }),
        grant({ key: "terminals.max", limit: 9, startsAt: NOW - DAY }),
      ],
      status: "active",
      now: NOW,
    });
    expect(r.features.get("terminals.max")?.limit).toBe(9);
  });

  it.each(["trialing", "active", "past_due"] as const)("%s: nothing restricted", (status) => {
    const r = resolveEntitlements({ planFeatures: growth, grants: [], status, now: NOW });
    expect(r.state).toBe("normal");
    expect(r.features.get("loyalty")?.enabled).toBe(true);
  });

  it("grace keeps features but freezes growth", () => {
    const r = resolveEntitlements({ planFeatures: growth, grants: [], status: "grace", now: NOW });
    expect(r.state).toBe("growth_frozen");
    expect(r.features.get("loyalty")?.enabled).toBe(true);
  });

  const withMcp = [
    ...growth.filter((f) => f.key !== "mcp.store"),
    { key: "mcp.store", enabled: true },
  ];
  const on = (status: "suspended" | "canceled", planFeatures: PlanFeature[]) => {
    const r = resolveEntitlements({ planFeatures, grants: [], status, now: NOW });
    expect(r.state).toBe("suspended");
    return [...r.features].filter(([, f]) => f.enabled).map(([key]) => key);
  };

  it("suspended: everything is off except the Store MCP server, so data stays readable", () => {
    expect(on("suspended", withMcp)).toEqual(["mcp.store"]);
    // Suspension grants nothing: a plan without it stays without it.
    expect(on("suspended", growth)).toEqual([]);
  });

  it("canceled: every feature is off", () => {
    expect(on("canceled", withMcp)).toEqual([]);
  });

  it("no subscription: everything off", () => {
    const r = resolveEntitlements({ planFeatures: growth, grants: [], status: null, now: NOW });
    expect(r.state).toBe("none");
    expect(r.features.get("loyalty")?.enabled).toBe(false);
  });

  it("exposes the feature-key list", () => {
    expect(FEATURE_KEYS).toContain("loyalty");
    expect(new Set(FEATURE_KEYS).size).toBe(FEATURE_KEYS.length);
  });
});
