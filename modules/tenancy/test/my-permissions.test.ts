import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TENANCY_PERMISSIONS } from "../src/permissions.ts";

import {
  INVITE_SECRET,
  appFor,
  createBusiness,
  fakeSessions,
  get,
  inTenant,
  inviteAndAccept,
  memberAuth,
  roleIdOf,
  setup,
  userAuth,
} from "./helpers.ts";

import type pg from "pg";

// Other modules' permissions are not in the tenancy-only catalog; the app catalog is the union of all modules.
const APP_PERMISSIONS = [
  ...TENANCY_PERMISSIONS,
  "loyalty:adjust",
  "customers:merge",
  "sales:read",
  "sales:sell",
];

let pool: pg.Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ pool, drop } = await setup());
});
afterAll(async () => {
  await drop();
});

const appFrom = (auth: Parameters<typeof appFor>[1]) =>
  appFor(pool, auth, fakeSessions(), undefined, {
    inviteSecret: INVITE_SECRET,
    catalog: APP_PERMISSIONS,
  });

describe("GET /v1/tenancy/me/permissions", () => {
  it("owner holds every catalog permission; cashier does not hold loyalty:adjust", async () => {
    const owner = uuidv7();
    const tenantId = await createBusiness(pool, owner);
    const cashierRole = await roleIdOf(pool, tenantId, "cashier");
    const cashier = await inviteAndAccept(pool, owner, tenantId, "cashier@example.com", [
      cashierRole,
    ]);

    const ownerRes = await get(
      appFrom(await memberAuth(pool, owner, tenantId)),
      "/v1/tenancy/me/permissions",
    );
    expect(ownerRes.status).toBe(200);
    const ownerBody = (await ownerRes.json()) as { permissions: string[] };
    expect(ownerBody.permissions).toEqual([...APP_PERMISSIONS].sort());
    expect(ownerBody.permissions).toContain("loyalty:adjust");
    expect(ownerBody.permissions).toContain("customers:merge");

    const cashierRes = await get(
      appFrom(await memberAuth(pool, cashier.userId, tenantId)),
      "/v1/tenancy/me/permissions",
    );
    expect(cashierRes.status).toBe(200);
    const cashierBody = (await cashierRes.json()) as { permissions: string[] };
    expect(cashierBody.permissions).not.toContain("loyalty:adjust");
    expect(cashierBody.permissions).not.toContain("customers:merge");
    expect(cashierBody.permissions).toContain("sales:sell");
  });

  it("sends Cache-Control private, no-store", async () => {
    const owner = uuidv7();
    const tenantId = await createBusiness(pool, owner);
    const res = await get(
      appFrom(await memberAuth(pool, owner, tenantId)),
      "/v1/tenancy/me/permissions",
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("branch-scoped caller holds a permission only through a branch in their scope", async () => {
    const owner = uuidv7();
    const tenantId = await createBusiness(pool, owner);
    const branchId = (
      (await inTenant(pool, tenantId, (q) => q("select id from tenancy.branches limit 1"))) as {
        id: string;
      }[]
    )[0]?.id;
    if (branchId === undefined) throw new Error("no branch");
    const cashierRole = await roleIdOf(pool, tenantId, "cashier");
    const invited = await inviteAndAccept(
      pool,
      owner,
      tenantId,
      "scoped@example.com",
      [cashierRole],
      [branchId],
    );

    const scoped = await memberAuth(pool, invited.userId, tenantId);
    const res = await get(appFrom(scoped), "/v1/tenancy/me/permissions");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { permissions: string[] }).permissions).toContain("sales:sell");

    // A caller whose scope names no branch holds nothing branch-bound (fail closed, as in authorize).
    const noBranch = { ...scoped, branchScope: [] as string[] };
    const empty = await get(appFrom(noBranch), "/v1/tenancy/me/permissions");
    expect(((await empty.json()) as { permissions: string[] }).permissions).toEqual([]);
  });

  it("anonymous caller gets 401", async () => {
    expect((await get(appFrom({ kind: "anonymous" }), "/v1/tenancy/me/permissions")).status).toBe(
      401,
    );
  });

  it("signed-in caller with no active tenant gets 404", async () => {
    expect((await get(appFrom(userAuth(uuidv7())), "/v1/tenancy/me/permissions")).status).toBe(404);
  });
});
