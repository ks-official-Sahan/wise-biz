import { describe, expect, it, vi } from "vitest";

import { api } from "./api.ts";
import { heldPermissionsQuery, mayShow, permissionKeys } from "./permissions.ts";

vi.mock("./api.ts", () => ({ api: vi.fn(() => Promise.resolve({ permissions: [] })) }));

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

describe("heldPermissionsQuery", () => {
  it("asks the tenancy API for the caller's permissions, cancellable with the query", async () => {
    const signal = new AbortController().signal;
    await heldPermissionsQuery("t-1").queryFn({ signal });
    expect(api).toHaveBeenCalledWith("GET", "/v1/tenancy/me/permissions", { signal });
  });

  it("keys by tenant and exposes the grants as a set for mayShow", () => {
    const q = heldPermissionsQuery("t-1");
    expect(q.queryKey).toEqual(["t-1", "permissions", "me"]);
    const held = q.select({ permissions: ["loyalty:write", "loyalty:read"] });
    expect(mayShow(held, "loyalty:write")).toBe(true);
    expect(mayShow(held, "loyalty:adjust")).toBe(false);
  });
});
