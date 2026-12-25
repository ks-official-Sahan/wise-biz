import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { startRedis, testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startServer } from "../src/server.ts";
import { STORE_MCP_LOOKUP_PATH } from "../src/store-mcp-lookup.ts";

import { onFreePort } from "./helpers.ts";

import type { RunningServer } from "../src/server.ts";
import type { RedisHarness, TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** The internal customer lookup of the Store MCP (ADR 0049), with real OAuth tokens and the production wiring. */
const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const CONSOLE = "http://localhost:3000";
const MCP = "http://localhost:3003/mcp";
const REDIRECT = "http://127.0.0.1:8976/callback";
const PASSWORD = "Correct-Horse-Battery-9";
const PHONE = "+94771234567";
const EMAIL = "jane.doe@example.test";

let redis: RedisHarness;
let db: TestDatabase;
let server: RunningServer;
let admin: pg.Pool;
let base: string;
let tenantId: string;
let userId: string;
let cookie: string;
let token: string;
let foreignToken: string;
let clientId: string;
let customerId: string;

const boot = (resource: string) =>
  onFreePort((port) =>
    startServer({
      NODE_ENV: "test",
      LOG_LEVEL: "fatal",
      DATABASE_URL: db.url("app"),
      DATABASE_IDENTITY_URL: db.url("identity"),
      DATABASE_PLATFORM_URL: db.url("platform"),
      AUTH_SECRET: "oauth-test-secret-".padEnd(40, "x"),
      AUTH_URL: CONSOLE,
      AUTH_RP_ID: "localhost",
      MAIL_FROM: "no-reply@wise-biz.local",
      INVITE_SECRET: "oauth-invite-secret-".padEnd(40, "x"),
      PIN_PEPPER: "oauth-pin-pepper-".padEnd(40, "x"),
      CUSTOMER_KEK: "oauth-customer-kek-".padEnd(43, "x"),
      STOREFRONT_SHOPPER_SECRET: "oauth-shopper-secret-".padEnd(40, "x"),
      STORAGE_BUCKET: "test-bucket",
      STORAGE_ACCESS_KEY_ID: "test-access",
      STORAGE_SECRET_ACCESS_KEY: "test-secret-not-real",
      CONSOLE_URL: CONSOLE,
      CORS_ORIGINS: CONSOLE,
      REDIS_URL: redis.url,
      STORE_MCP_URL: resource,
      PORT: port,
    }),
  );

const send = (
  at: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> =>
  fetch(`${at}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", origin: CONSOLE, ...headers },
    body: JSON.stringify(body),
  });

/** Sign-up, choose the business, then authorization code + PKCE with consent against one server. */
async function grant(at: string, resource: string): Promise<{ token: string; clientId: string }> {
  const registered = await send(at, "/v1/auth/oauth2/register", {
    client_name: "Test MCP client",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
  });
  const id = ((await registered.json()) as { client_id: string }).client_id;
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: id,
    redirect_uri: REDIRECT,
    scope: "openid offline_access",
    state: "st",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
  });
  const authorized = await fetch(`${at}/v1/auth/oauth2/authorize?${query.toString()}`, {
    headers: { cookie },
  });
  const consentUrl = new URL(((await authorized.json()) as { url: string }).url);
  const consent = await send(
    at,
    "/v1/auth/oauth2/consent",
    { accept: true, oauth_query: consentUrl.search.slice(1) },
    { cookie },
  );
  const { url } = (await consent.json()) as { url: string };
  const res = await fetch(`${at}/v1/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: new URL(url).searchParams.get("code") ?? "",
      code_verifier: verifier,
      client_id: id,
      redirect_uri: REDIRECT,
      resource,
    }),
  });
  return { token: ((await res.json()) as { access_token: string }).access_token, clientId: id };
}

/** Replaces the member's role with the manager role holding exactly these grants; none = owner. */
async function setGrants(permissions: string[] | "owner") {
  const roleId = uuidv7();
  // The tenancy triggers require the tenant context for every grant change.
  await withTenantTx(admin, { tenantId, requestId: "seed" }, async (tx) => {
    for (const table of ["membership_roles", "role_permissions", "roles"]) {
      await tx.query(`delete from tenancy.${table} where tenant_id = $1`, [tenantId]);
    }
    await tx.query("insert into tenancy.roles (id, tenant_id, name) values ($1, $2, $3)", [
      roleId,
      tenantId,
      permissions === "owner" ? "owner" : "manager",
    ]);
    for (const p of permissions === "owner" ? [] : permissions) {
      await tx.query(
        "insert into tenancy.role_permissions (tenant_id, role_id, permission) values ($1, $2, $3)",
        [tenantId, roleId, p],
      );
    }
  });
  await admin.query(
    `insert into tenancy.membership_roles (tenant_id, membership_id, role_id)
     select tenant_id, id, $3 from tenancy.memberships where tenant_id = $1 and user_id = $2`,
    [tenantId, userId, roleId],
  );
}

const lookup = (body: unknown, bearer: string | null = token) =>
  send(base, STORE_MCP_LOOKUP_PATH, body, {
    ...(bearer !== null && { authorization: `Bearer ${bearer}` }),
  });

beforeAll(async () => {
  [redis, db] = await Promise.all([startRedis(), testDatabase()]);
  await migrate(
    db.url("migrator"),
    ["infra", "audit", "identity", "tenancy", "billing", "shortlinks", "customers"].map(
      (module) => ({ module, dir: join(modulesDir, module, "migrations") }),
    ),
  );
  admin = createPool(db.url("admin"), { max: 2 });
  server = await boot(MCP);
  base = `http://127.0.0.1:${String(server.port)}`;

  const email = "owner@example.test";
  await send(base, "/v1/auth/sign-up/email", { email, password: PASSWORD, name: "Owner" });
  const user = await admin.query<{ id: string }>(
    "update identity.users set email_verified = true where email = $1 returning id",
    [email],
  );
  userId = user.rows[0]?.id ?? "";
  tenantId = uuidv7();
  await admin.query(
    "insert into tenancy.tenants (tenant_id, name, country) values ($1, 'Shop', 'LK')",
    [tenantId],
  );
  await admin.query("insert into tenancy.memberships (tenant_id, user_id) values ($1, $2)", [
    tenantId,
    userId,
  ]);
  await admin.query(
    `insert into billing.entitlement_grants (tenant_id, id, key, source, reason)
     values ($1, $2, 'mcp.store', 'manual', 'test')`,
    [tenantId, uuidv7()],
  );
  const signedIn = await send(base, "/v1/auth/sign-in/email", { email, password: PASSWORD });
  cookie = signedIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  expect((await send(base, "/v1/tenancy/switch", { tenantId }, { cookie })).status).toBe(204);
  await setGrants("owner");
  const created = await send(
    base,
    "/v1/customers",
    { displayName: "Jane Doe", phone: PHONE, email: EMAIL, note: "likes tea" },
    { cookie, "idempotency-key": uuidv7() },
  );
  customerId = ((await created.json()) as { id: string }).id;
  ({ token, clientId } = await grant(base, MCP));

  // Same database and signing keys, another audience.
  const other = await boot("http://localhost:3101/mcp");
  foreignToken = (
    await grant(`http://127.0.0.1:${String(other.port)}`, "http://localhost:3101/mcp")
  ).token;
  await other.close();
}, 180_000);

afterAll(async () => {
  await server.close();
  await admin.end();
  await Promise.all([redis.stop(), db.drop()]);
});

const clear = () => ({
  customer: { id: customerId, displayName: "Jane Doe", phone: PHONE, email: EMAIL, masked: false },
});

describe("POST /internal/mcp/customer-lookup", () => {
  it("masks without customers:view_pii: no clear value anywhere in the response", async () => {
    await setGrants(["customers:read"]);
    // A national number is normalized with the business's country.
    for (const query of [{ phone: "077 123 4567" }, { email: EMAIL }]) {
      const res = await lookup(query);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(JSON.parse(body)).toEqual({
        customer: {
          id: customerId,
          displayName: "Jane Doe",
          phone: "*********567",
          email: "j***@example.test",
          masked: true,
        },
      });
      for (const secret of [PHONE, "771234567", "jane.doe", "likes tea"]) {
        expect(body).not.toContain(secret);
      }
    }
  });

  it("shows full details with customers:view_pii, and to the owner", async () => {
    await setGrants(["customers:read", "customers:view_pii"]);
    expect(await (await lookup({ phone: PHONE })).json()).toEqual(clear());
    await admin.query("update tenancy.memberships set branch_ids = $2 where tenant_id = $1", [
      tenantId,
      [uuidv7()],
    ]);
    expect(await (await lookup({ phone: PHONE })).json()).toEqual(clear());
    await admin.query("update tenancy.memberships set branch_ids = null where tenant_id = $1", [
      tenantId,
    ]);
    await setGrants("owner");
    expect(await (await lookup({ email: EMAIL })).json()).toEqual(clear());
  });

  it("answers a miss with null and a bad value with 422", async () => {
    await setGrants("owner");
    expect(await (await lookup({ phone: "+94770000000" })).json()).toEqual({ customer: null });
    expect((await lookup({ phone: "nope" })).status).toBe(422);
    expect((await lookup({})).status).toBe(422);
  });

  it("is 404 without a token, for a junk token and for another audience's token", async () => {
    await setGrants("owner");
    // A real JWT, so the refusal is about its audience and not a failed grant.
    expect(foreignToken).toMatch(/^ey/);
    for (const bearer of [null, "not-a-jwt", foreignToken]) {
      expect((await lookup({ phone: PHONE }, bearer)).status).toBe(404);
    }
  });

  it("is 404 without customers:read", async () => {
    await setGrants(["customers:view_pii"]);
    expect((await lookup({ phone: PHONE })).status).toBe(404);
  });

  it("still answers a suspended business: the lookup is a read", async () => {
    await setGrants("owner");
    await admin.query(
      `insert into billing.subscriptions (tenant_id, id, plan_id, status)
       select $1, $2, id, 'suspended' from billing.plans where code = 'enterprise'`,
      [tenantId, uuidv7()],
    );
    // Past the entitlement cache's TTL, so the status is the one read.
    await new Promise((resolve) => setTimeout(resolve, 5_100));
    expect((await lookup({ phone: PHONE })).status).toBe(200);
    await admin.query("delete from billing.subscriptions where tenant_id = $1", [tenantId]);
  }, 15_000);

  it("is 404 once the consent is deleted", async () => {
    await setGrants("owner");
    await admin.query("delete from identity.oauth_consents where client_id = $1", [clientId]);
    expect((await lookup({ phone: PHONE })).status).toBe(404);
  });
});
