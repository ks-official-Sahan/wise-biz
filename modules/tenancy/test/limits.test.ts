import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  appFor,
  createBusiness,
  fakeSessions,
  inTenant,
  inviteAndAccept,
  memberAuth,
  ownerApp,
  post,
  put,
  patch,
  roleIdOf,
  setup,
  userAuth,
} from "./helpers.ts";

import type pg from "pg";

let pool: pg.Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ pool, drop } = await setup());
});
afterAll(async () => {
  await drop();
});

const key = (): string => `k-${uuidv7()}`;
const caps: Record<string, number | null> = {};
const limit = (k: string): number | null => caps[k] ?? null;

async function business() {
  const owner = uuidv7();
  const tenantId = await createBusiness(pool, owner);
  const app = await ownerApp(pool, owner, tenantId, undefined, limit);
  return { owner, tenantId, app };
}
const newBranch = (app: Awaited<ReturnType<typeof business>>["app"]) =>
  post(
    app,
    "/v1/tenancy/branches",
    {
      id: uuidv7(),
      name: "B",
      kind: "store",
      timezone: "Asia/Colombo",
      currency: "LKR",
      taxRegion: "LK",
    },
    key(),
  );
const branchStatus = (
  app: Awaited<ReturnType<typeof business>>["app"],
  id: string,
  status: string,
) => patch(app, `/v1/tenancy/branches/${id}`, { status }, key());
const invite = (app: Awaited<ReturnType<typeof business>>["app"], email: string, roleId: string) =>
  post(app, "/v1/tenancy/invites", { id: uuidv7(), email, roleIds: [roleId] }, key());

describe("branches.max", () => {
  it("concurrent creates never exceed the cap; LIMIT_REACHED carries the upgrade hint", async () => {
    const b = await business();
    caps["branches.max"] = 3; // createBusiness already made one
    const res = await Promise.all(Array.from({ length: 6 }, () => newBranch(b.app)));
    expect(res.filter((r) => r.status === 201)).toHaveLength(2);
    const refused = res.filter((r) => r.status === 402);
    expect(refused).toHaveLength(4);
    expect(JSON.stringify(await refused[0]?.json())).toMatch(/Upgrade/);
    const [{ n }] = (await inTenant(pool, b.tenantId, (q) =>
      q("select count(*)::int n from tenancy.branches"),
    )) as [{ n: number }];
    expect(n).toBe(3);
  });

  it("suspending frees a slot, re-activating takes it back and is refused at the cap", async () => {
    const b = await business();
    caps["branches.max"] = 2;
    const created = await newBranch(b.app);
    expect(created.status).toBe(201);
    const { branchId } = (await created.json()) as { branchId: string };
    expect((await newBranch(b.app)).status).toBe(402);
    expect((await branchStatus(b.app, branchId, "suspended")).status).toBe(200);
    expect((await newBranch(b.app)).status).toBe(201);
    expect((await branchStatus(b.app, branchId, "active")).status).toBe(402);
    caps["branches.max"] = null;
    expect((await branchStatus(b.app, branchId, "active")).status).toBe(200);
  });
});

describe("users.max", () => {
  it("concurrent invites never exceed the cap; pending invites hold a seat", async () => {
    const b = await business();
    caps["users.max"] = 4; // owner holds one seat
    const cashier = await roleIdOf(pool, b.tenantId, "cashier");
    const res = await Promise.all(
      Array.from({ length: 7 }, (_, i) => invite(b.app, `u${String(i)}@example.com`, cashier)),
    );
    expect(res.filter((r) => r.status === 201)).toHaveLength(3);
    const refused = res.filter((r) => r.status === 402);
    expect(refused).toHaveLength(4);
    expect(JSON.stringify(await refused[0]?.json())).toMatch(/Upgrade/);
  });

  it("re-activating a member is refused at the cap", async () => {
    const b = await business();
    caps["users.max"] = null;
    const cashier = await roleIdOf(pool, b.tenantId, "cashier");
    const m = await inviteAndAccept(pool, b.owner, b.tenantId, "m@example.com", [cashier]);
    const url = `/v1/tenancy/members/${m.membershipId}/status`;
    expect((await put(b.app, url, { status: "suspended" }, key())).status).toBe(200);
    caps["users.max"] = 1; // only the owner fits
    const r = await put(b.app, url, { status: "active" }, key());
    expect(r.status).toBe(402);
    caps["users.max"] = 2;
    expect((await put(b.app, url, { status: "active" }, key())).status).toBe(200);
  });
});

describe("member suspension", () => {
  it("a suspended member cannot sign in to the tenant; re-activation restores it", async () => {
    const b = await business();
    caps["users.max"] = null;
    const cashier = await roleIdOf(pool, b.tenantId, "cashier");
    const m = await inviteAndAccept(pool, b.owner, b.tenantId, "s@example.com", [cashier]);
    const url = `/v1/tenancy/members/${m.membershipId}/status`;
    expect((await memberAuth(pool, m.userId, b.tenantId)).kind).toBe("user");
    expect((await put(b.app, url, { status: "suspended" }, key())).status).toBe(200);
    // The kernel session resolver builds its context from this exact loader; null = no tenant.
    const after = await memberAuth(pool, m.userId, b.tenantId);
    expect(after).toEqual(userAuth(m.userId, null));
    expect((await put(b.app, url, { status: "active" }, key())).status).toBe(200);
    expect(await memberAuth(pool, m.userId, b.tenantId)).toMatchObject({ tenantId: b.tenantId });
  });

  it("the last active owner can never be suspended; a second owner can be", async () => {
    const b = await business();
    caps["users.max"] = null;
    const ownerMember = (await (await b.app.request("/v1/tenancy/members")).json()) as {
      members: { membershipId: string; userId: string }[];
    };
    const mine = ownerMember.members.find((m) => m.userId === b.owner)?.membershipId ?? "";
    const own = `/v1/tenancy/members/${mine}/status`;
    expect((await put(b.app, own, { status: "suspended" }, key())).status).toBe(409);

    const ownerRole = await roleIdOf(pool, b.tenantId, "owner");
    const second = await inviteAndAccept(pool, b.owner, b.tenantId, "o2@example.com", [ownerRole]);
    const secondUrl = `/v1/tenancy/members/${second.membershipId}/status`;
    expect((await put(b.app, secondUrl, { status: "suspended" }, key())).status).toBe(200);
    // The second owner is suspended, so the first is the last active owner again.
    expect((await put(b.app, own, { status: "suspended" }, key())).status).toBe(409);
    // Two owners suspending each other at once: exactly one can win.
    expect((await put(b.app, secondUrl, { status: "active" }, key())).status).toBe(200);
    const secondApp = appFor(
      pool,
      await memberAuth(pool, second.userId, b.tenantId),
      fakeSessions(),
    );
    const res = await Promise.all([
      put(b.app, secondUrl, { status: "suspended" }, key()),
      put(secondApp, own, { status: "suspended" }, key()),
    ]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});
