import { PLATFORM_ADMIN_ROLE } from "@wise-biz/policy";
import { describe, expect, it } from "vitest";

import { build, devHeaders, headerAuth, USER } from "./helpers.ts";

import type { AuthResolver } from "../src/kernel/auth/index.ts";

/** Test-only: `x-wb-dev-platform: admin` adds the platform role (headerAuth drops it, as tenant roles cannot carry it). */
const platformAuth: AuthResolver = async (c) => {
  const auth = await headerAuth(c);
  if (auth.kind !== "user" || c.req.header("x-wb-dev-platform") !== "admin") return auth;
  return { ...auth, roles: [...auth.roles, PLATFORM_ADMIN_ROLE] };
};

const staff = devHeaders({ "x-wb-dev-platform": "admin", "x-wb-dev-roles": "" });
const staffNoTenant = { ...staff, "x-wb-dev-tenant": "none" };

async function get(path: string, headers: Record<string, string>) {
  const { app } = build({ auth: platformAuth });
  return app.request(path, { headers });
}

describe("platform console API guard", () => {
  it("platform staff reach the platform API, with or without a tenant", async () => {
    const res = await get("/v1/platform/session", staff);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { userId: string }).userId).toBe(USER);
    expect((await get("/v1/platform/session", staffNoTenant)).status).toBe(200);
  });

  it.each([
    ["anonymous", {}],
    ["owner", devHeaders()],
    ["manager", devHeaders({ "x-wb-dev-roles": "manager" })],
    ["signed in without tenant", { ...devHeaders(), "x-wb-dev-tenant": "none" }],
  ])("%s gets 404 NOT_FOUND on every platform route", async (_who, headers) => {
    for (const path of ["/v1/platform/session", "/v1/platform/does-not-exist"]) {
      const res = await get(path, headers);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { code: string }).code).toBe("NOT_FOUND");
    }
  });

  it("an unknown platform path is 404 for staff too", async () => {
    expect((await get("/v1/platform/does-not-exist", staff)).status).toBe(404);
  });
});
