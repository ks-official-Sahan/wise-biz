import { SubscriptionDowngradedV1 } from "@wise-biz/contracts";
import { withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDowngradeConsumer } from "../src/consumers/downgrade.ts";

import {
  createBusiness,
  inTenant,
  inviteAndAccept,
  ownerApp,
  patch,
  post,
  put,
  roleIdOf,
  setup,
} from "./helpers.ts";

import type pg from "pg";

let pool: pg.Pool;
let worker: pg.Pool;
let migrator: pg.Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ pool, worker, migrator, drop } = await setup());
});
afterAll(async () => {
  await drop();
});

const caps: Record<string, number | null> = {};
const key = () => uuidv7();
const consumer = createDowngradeConsumer({ ids: { uuidv7 }, now: () => new Date() });

/** Delivers the event the way the bus does: one tenant transaction, as the worker role. */
async function deliver(
  tenantId: string,
  limits: { branches: number | null; users: number | null },
) {
  const payload = SubscriptionDowngradedV1.parse({
    id: uuidv7(),
    type: SubscriptionDowngradedV1.type,
    version: 1,
    source: "workers/billing",
    tenantId,
    subject: tenantId,
    time: new Date().toISOString(),
    correlationId: "t",
    actor: { type: "system", id: "billing-downgrade" },
    data: { tenantId, planCode: "starter", limits: { ...limits, terminals: null } },
  });
  await withTenantTx(worker, { tenantId, requestId: "t" }, (tx) =>
    consumer.handle({ payload }, { client: tx as unknown as pg.PoolClient }),
  );
}

const branchStatuses = (tenantId: string) =>
  inTenant(pool, tenantId, (q) =>
    q("select id, status from tenancy.branches order by created_at, id"),
  ) as Promise<{ id: string; status: string }[]>;

describe("downgrade excess", () => {
  it("suspends excess branches and members, never deletes; the owner picks within the limit", async () => {
    const owner = uuidv7();
    const tenantId = await createBusiness(pool, owner);
    caps["branches.max"] = null;
    caps["users.max"] = null;
    const app = await ownerApp(pool, owner, tenantId, undefined, (k) => caps[k] ?? null);
    for (let i = 0; i < 2; i += 1)
      expect(
        (
          await post(
            app,
            "/v1/tenancy/branches",
            {
              id: uuidv7(),
              name: `B${String(i)}`,
              kind: "store",
              timezone: "Asia/Colombo",
              currency: "LKR",
              taxRegion: "LK",
            },
            key(),
          )
        ).status,
      ).toBe(201);
    const cashier = await roleIdOf(pool, tenantId, "cashier");
    const m1 = await inviteAndAccept(pool, owner, tenantId, "a@example.com", [cashier]);
    const m2 = await inviteAndAccept(pool, owner, tenantId, "b@example.com", [cashier]);

    await deliver(tenantId, { branches: 1, users: 2 });
    await deliver(tenantId, { branches: 1, users: 2 }); // redelivery changes nothing

    const branches = await branchStatuses(tenantId);
    expect(branches.map((b) => b.status)).toEqual(["active", "suspended", "suspended"]);
    const outbox = (await inTenant(migrator, tenantId, (q) =>
      q("select payload from infra.outbox where type = 'tenancy.branch.updated'"),
    )) as { payload: { data: { branchId: string; status: string; name: string } } }[];
    expect(outbox.map((o) => o.payload.data.branchId).sort()).toEqual(
      branches
        .filter((b) => b.status === "suspended")
        .map((b) => b.id)
        .sort(),
    ); // one event per suspended branch; the redelivery added none
    expect(
      outbox.every((o) => o.payload.data.status === "suspended" && o.payload.data.name !== ""),
    ).toBe(true);
    const members = (await inTenant(pool, tenantId, (q) =>
      q("select id, status from tenancy.memberships"),
    )) as { id: string; status: string }[];
    expect(members).toHaveLength(3); // nothing deleted
    expect(members.filter((m) => m.status === "active")).toHaveLength(2);
    expect(members.find((m) => m.id === m1.membershipId)?.status).toBe("active"); // oldest cashier stays
    expect(members.find((m) => m.id === m2.membershipId)?.status).toBe("suspended");

    // Owner picks: the plan now allows 1 branch and 2 seats.
    caps["branches.max"] = 1;
    caps["users.max"] = 2;
    const [kept, second, third] = branches as [
      (typeof branches)[0],
      (typeof branches)[0],
      (typeof branches)[0],
    ];
    const status = (id: string, s: string) =>
      patch(app, `/v1/tenancy/branches/${id}`, { status: s }, key());
    expect((await status(second.id, "active")).status).toBe(402); // beyond the limit
    expect((await status(kept.id, "suspended")).status).toBe(200);
    expect((await status(second.id, "active")).status).toBe(200); // the owner's pick
    expect((await status(third.id, "active")).status).toBe(402);

    const url = (id: string) => `/v1/tenancy/members/${id}/status`;
    expect((await put(app, url(m2.membershipId), { status: "active" }, key())).status).toBe(402);
    expect((await put(app, url(m1.membershipId), { status: "suspended" }, key())).status).toBe(200);
    expect((await put(app, url(m2.membershipId), { status: "active" }, key())).status).toBe(200);
  });
});
