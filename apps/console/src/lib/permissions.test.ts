import { describe, expect, it } from "vitest";

import { mayShow, permissionKeys } from "./permissions.ts";

describe("mayShow", () => {
  const held = new Set(["loyalty:read", "customers:merge"]);

  it("shows a control the caller holds", () => {
    expect(mayShow(held, "customers:merge")).toBe(true);
  });

  it("hides a control the caller lacks once the permissions are known", () => {
    expect(mayShow(held, "loyalty:adjust")).toBe(false);
    expect(mayShow(new Set(), "loyalty:adjust")).toBe(false);
  });

  it("shows while the permissions are unknown: the server still answers 404 for a caller without the grant", () => {
    expect(mayShow(undefined, "loyalty:adjust")).toBe(true);
  });
});

describe("permissionKeys", () => {
  it("scopes the held-permissions query to the tenant", () => {
    expect(permissionKeys.mine("t-1")).toEqual(["t-1", "permissions", "me"]);
  });
});
