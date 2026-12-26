import { join } from "node:path";

import { createPool, migrate } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { PLATFORM_AUDIT_SCOPE } from "@wise-biz/module-infra";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { createLogger } from "../src/logger.ts";
import { revokeAllMcpGrants } from "../src/mcp-grants.ts";
import { docModules } from "../src/modules.ts";

import { baseEnv, headerAuth, okRedis } from "./helpers.ts";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv } from "@wise-biz/module-kit";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const LIST = "/v1/mcp-grants";
const REVOKE = "/v1/mcp-grants/revoke";

let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Pool;
let app: OpenAPIHono<AppEnv>;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(
    db.url("migrator"),
    ["infra", "audit", "identity", "tenancy", "billing"].map((module) => ({
      module,
      dir: join(modulesDir, module, "migrations"),
    })),
  );
  pool = createPool(db.url("app"), { max: 5 });
  admin = createPool(db.url("admin"), { max: 2 });
  app = createApp({
    modules: docModules,
    pool,
    redis: okRedis,
    env: baseEnv,
    auth: headerAuth,
    logger: createLogger("silent"),
  });
});

afterAll(async () => {
  await Promise.all([pool.end(), admin.end()]);
  await db.drop();
});

/** A user with one connected client in `tenant`, seeded straight into the identity tables. */
async function connected(tenant: string, name = "Claude") {
  const userId = uuidv7();
  const clientId = `client-${uuidv7()}`;
  await admin.query("insert into identity.users (id, name, email) values ($1, 'Ann', $2)", [
    userId,
    `${userId}@example.test`,
  ]);
  await admin.query(
    "insert into identity.oauth_clients (client_id, name, redirect_uris) values ($1, $2, '{}')",
    [clientId, name],
  );
  const consent = await admin.query<{ id: string }>(
    `insert into identity.oauth_consents (client_id, user_id, reference_id, scopes, created_at, updated_at)
     values ($1, $2, $3, '{openid}', now(), now()) returning id`,
    [clientId, userId, tenant],
  );
  await admin.query(
    `insert into identity.oauth_refresh_tokens (token, client_id, user_id, reference_id, scopes, expires_at, created_at)
     values ($1, $2, $3, $4, '{openid}', now() + interval '1 day', now())`,
    [`hash-${uuidv7()}`, clientId, userId, tenant],
  );
  return { userId, clientId, grantId: consent.rows[0]?.id ?? "" };
}

const as = (tenant: string, userId: string, roles = "cashier"): Record<string, string> => ({
  "x-wb-dev-tenant": tenant,
  "x-wb-dev-user": userId,
  "x-wb-dev-roles": roles,
});

const list = async (headers: Record<string, string>) => {
  const res = await app.request(LIST, { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as { grants: Record<string, unknown>[]; nextCursor: string | null };
};

const revoke = (headers: Record<string, string>, grantId: string, key = `k-${uuidv7()}`) =>
  app.request(REVOKE, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ grantId }),
  });

const count = async (sql: string, params: unknown[]): Promise<number> =>
  Number((await admin.query<{ n: string }>(sql, params)).rows[0]?.n);
const consents = (tenant: string) =>
  count("select count(*) n from identity.oauth_consents where reference_id = $1", [tenant]);

describe("connected MCP clients API", () => {
  it("shows a member their own clients and a manager everyone's, without secrets", async () => {
    const tenant = uuidv7();
    const mine = await connected(tenant, "Claude");
    const theirs = await connected(tenant, "Cursor");
    await connected(uuidv7());

    const own = await list(as(tenant, mine.userId));
    expect(own.grants).toEqual([
      {
        id: mine.grantId,
        clientName: "Claude",
        userName: "Ann",
        mine: true,
        createdAt: expect.any(String) as string,
        lastUsedAt: expect.any(String) as string,
      },
    ]);
    const all = await list(as(tenant, mine.userId, "owner"));
    expect(all.grants.map((g) => [g.id, g.mine])).toEqual([
      [theirs.grantId, false],
      [mine.grantId, true],
    ]);
    expect(JSON.stringify(all)).not.toMatch(/hash-|token|secret/i);

    const first = (await (
      await app.request(`${LIST}?limit=1`, { headers: as(tenant, mine.userId, "owner") })
    ).json()) as { grants: { id: string }[]; nextCursor: string };
    const second = (await (
      await app.request(`${LIST}?limit=1&after=${first.nextCursor}`, {
        headers: as(tenant, mine.userId, "owner"),
      })
    ).json()) as { grants: { id: string }[]; nextCursor: null };
    expect([first.grants[0]?.id, second.grants[0]?.id]).toEqual([theirs.grantId, mine.grantId]);
    expect(second.nextCursor).toBeNull();
  });

  it("revokes with one audit row and one outbox event, and replays a retry", async () => {
    const tenant = uuidv7();
    const g = await connected(tenant, "Claude");
    const key = `k-${uuidv7()}`;

    const res = await revoke(as(tenant, g.userId), g.grantId, key);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: g.grantId });
    const retry = await revoke(as(tenant, g.userId), g.grantId, key);
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotency-replayed")).toBe("true");

    expect(await consents(tenant)).toBe(0);
    expect(
      await count("select count(*) n from identity.oauth_refresh_tokens where user_id = $1", [
        g.userId,
      ]),
    ).toBe(0);
    const audit = await admin.query(
      "select actor_id, action, entity_id, before from audit.audit_log where tenant_id = $1",
      [tenant],
    );
    expect(audit.rows).toEqual([
      {
        actor_id: g.userId,
        action: "identity.mcp_grant.revoked",
        entity_id: g.grantId,
        before: { clientId: g.clientId, clientName: "Claude", userId: g.userId },
      },
    ]);
    const events = await admin.query(
      "select topic, key, type from infra.outbox where tenant_id = $1",
      [tenant],
    );
    expect(events.rows).toEqual([
      { topic: "identity", key: tenant, type: "identity.mcp_grant.revoked" },
    ]);
  });

  it("can revoke a client that registered a huge name", async () => {
    const tenant = uuidv7();
    const g = await connected(tenant, "x".repeat(70_000));
    expect((await list(as(tenant, g.userId))).grants[0]?.clientName).toHaveLength(200);
    expect((await revoke(as(tenant, g.userId), g.grantId)).status).toBe(200);
  });

  it("lets a manager revoke another member's client", async () => {
    const tenant = uuidv7();
    const g = await connected(tenant);
    expect((await revoke(as(tenant, uuidv7(), "owner"), g.grantId)).status).toBe(200);
    expect(await consents(tenant)).toBe(0);
  });

  it("revokes every business's grant of a user on password reset, audited in each", async () => {
    const [shop, other] = [uuidv7(), uuidv7()];
    const g = await connected(shop);
    const second = uuidv7();
    await admin.query(
      `insert into identity.oauth_consents (client_id, user_id, reference_id, scopes, created_at, updated_at)
       values ($1, $2, $3, '{openid}', now(), now()) returning id`,
      [g.clientId, g.userId, other],
    );
    await admin.query(
      `insert into identity.oauth_refresh_tokens (token, client_id, user_id, reference_id, scopes, expires_at, created_at)
       values ($1, $2, $3, $4, '{openid}', now() + interval '1 day', now())`,
      [`hash-${second}`, g.clientId, g.userId, other],
    );
    const bystander = await connected(shop);
    // A platform grant (ADR 0055) has no business; it goes with the reset too.
    const staff = await connected("platform");
    await admin.query("update identity.oauth_consents set user_id = $2 where client_id = $1", [
      staff.clientId,
      g.userId,
    ]);
    await admin.query(
      "update identity.oauth_refresh_tokens set user_id = $2 where client_id = $1",
      [staff.clientId, g.userId],
    );
    const identityPool = createPool(db.url("identity"), { max: 1 });
    try {
      await revokeAllMcpGrants({ pool, identityPool }, g.userId);
      // Nothing left the second time: no further rows.
      await revokeAllMcpGrants({ pool, identityPool }, g.userId);
    } finally {
      await identityPool.end();
    }
    const platformAudit = await admin.query(
      `select actor_type, actor_id, action, entity, entity_id, before from audit.audit_log
        where tenant_id = $1 and actor_id = $2`,
      [PLATFORM_AUDIT_SCOPE, g.userId],
    );
    expect(platformAudit.rows).toEqual([
      {
        actor_type: "user",
        actor_id: g.userId,
        action: "identity.platform_grant.revoked",
        entity: "identity.platform_grant",
        entity_id: staff.grantId,
        before: { clientId: staff.clientId, clientName: "Claude", userId: g.userId },
      },
    ]);

    for (const table of ["oauth_consents", "oauth_refresh_tokens"]) {
      expect(
        await count(`select count(*) n from identity.${table} where user_id = $1`, [g.userId]),
      ).toBe(0);
    }
    expect(await consents(shop)).toBe(1);
    expect(bystander.userId).not.toBe(g.userId);
    for (const tenant of [shop, other]) {
      const audit = await admin.query(
        "select actor_id, action from audit.audit_log where tenant_id = $1",
        [tenant],
      );
      expect(audit.rows).toEqual([{ actor_id: g.userId, action: "identity.mcp_grant.revoked" }]);
      expect(
        await count("select count(*) n from infra.outbox where tenant_id = $1", [tenant]),
      ).toBe(1);
    }
  });

  it("keeps a platform grant when its audit row cannot be written", async () => {
    const staff = await connected("platform");
    const identityPool = createPool(db.url("identity"), { max: 1 });
    await admin.query("revoke insert (actor_id) on audit.audit_log from wb_app");
    try {
      await expect(revokeAllMcpGrants({ pool, identityPool }, staff.userId)).rejects.toThrow();
    } finally {
      await admin.query("grant insert (actor_id) on audit.audit_log to wb_app");
      await identityPool.end();
    }
    expect(
      await count("select count(*) n from identity.oauth_consents where user_id = $1", [
        staff.userId,
      ]),
    ).toBe(1);
  });

  it("still disconnects the businesses' clients when the platform step fails", async () => {
    const shop = uuidv7();
    const g = await connected(shop);
    const staff = await connected("platform");
    await admin.query("update identity.oauth_consents set user_id = $2 where client_id = $1", [
      staff.clientId,
      g.userId,
    ]);
    const identityPool = createPool(db.url("identity"), { max: 1 });
    // Refuses only the platform audit row.
    await admin.query(
      `create policy test_no_platform on audit.audit_log as restrictive for insert to wb_app
         with check (tenant_id <> '${PLATFORM_AUDIT_SCOPE}')`,
    );
    try {
      await expect(revokeAllMcpGrants({ pool, identityPool }, g.userId)).rejects.toThrow();
    } finally {
      await admin.query("drop policy test_no_platform on audit.audit_log");
      await identityPool.end();
    }
    expect(await consents(shop)).toBe(0);
    expect(
      await count("select count(*) n from identity.oauth_consents where client_id = $1", [
        staff.clientId,
      ]),
    ).toBe(1);
  });

  it("disconnects the other businesses when one fails, and reports every failure", async () => {
    const [broken, fine, alsoBroken] = [uuidv7(), uuidv7(), uuidv7()];
    const g = await connected(broken);
    for (const tenant of [fine, alsoBroken]) {
      const more = await connected(tenant);
      await admin.query("update identity.oauth_consents set user_id = $2 where client_id = $1", [
        more.clientId,
        g.userId,
      ]);
    }
    const identityPool = createPool(db.url("identity"), { max: 1 });
    await admin.query(
      `create policy test_broken on audit.audit_log as restrictive for insert to wb_app
         with check (tenant_id not in ('${broken}', '${alsoBroken}'))`,
    );
    try {
      const failure = await revokeAllMcpGrants({ pool, identityPool }, g.userId).then(
        () => null,
        (err: unknown) => err,
      );
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toHaveLength(2);
    } finally {
      await admin.query("drop policy test_broken on audit.audit_log");
      await identityPool.end();
    }
    expect(await Promise.all([broken, fine, alsoBroken].map(consents))).toEqual([1, 0, 1]);
  });

  it("answers 404 for another member, another business and no business, and changes nothing", async () => {
    const tenant = uuidv7();
    const g = await connected(tenant);
    for (const headers of [
      as(tenant, uuidv7()),
      as(uuidv7(), g.userId, "owner"),
      as("none", g.userId),
    ]) {
      expect((await revoke(headers, g.grantId)).status).toBe(404);
    }
    expect((await app.request(LIST, { headers: as("none", g.userId) })).status).toBe(404);
    expect((await app.request(LIST)).status).toBe(401);
    expect(await consents(tenant)).toBe(1);
    expect(
      await count("select count(*) n from audit.audit_log where tenant_id = $1", [tenant]),
    ).toBe(0);
  });
});
