import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

import { createPool, migrate } from "@wise-biz/db";
import { startRedis, testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PLATFORM_MCP_CLIENT_ID, startServer } from "../src/server.ts";
import { STORE_MCP_LOOKUP_PATH } from "../src/store-mcp-lookup.ts";

import { onFreePort } from "./helpers.ts";

import type { RunningServer } from "../src/server.ts";
import type { RedisHarness, TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** The platform-staff OAuth server (ADR 0055) through the production wiring. */
const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const CONSOLE = "http://localhost:3000";
const STORE = "http://localhost:3003/mcp";
const PLATFORM = "http://localhost:3004/mcp";
const REDIRECT = "http://127.0.0.1:8976/callback";
const PASSWORD = "Correct-Horse-Battery-9";
const DISCOVERY = "/.well-known/oauth-authorization-server/v1/platform-auth";

let redis: RedisHarness;
let db: TestDatabase;
let admin: pg.Pool;
let server: RunningServer;
let plain: RunningServer;
let base: string;
let plainBase: string;
let cookie: string;
let userId: string;

const boot = (extra: Record<string, string>) =>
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
      STORE_MCP_URL: STORE,
      PORT: port,
      ...extra,
    }),
  );

const send = (at: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${at}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", origin: CONSOLE, ...headers },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  [redis, db] = await Promise.all([startRedis(), testDatabase()]);
  await migrate(
    db.url("migrator"),
    ["infra", "audit", "identity", "tenancy", "billing", "shortlinks"].map((module) => ({
      module,
      dir: join(modulesDir, module, "migrations"),
    })),
  );
  admin = createPool(db.url("admin"), { max: 2 });
  server = await boot({ PLATFORM_MCP_URL: PLATFORM });
  plain = await boot({});
  base = `http://127.0.0.1:${String(server.port)}`;
  plainBase = `http://127.0.0.1:${String(plain.port)}`;

  const email = "staff@example.test";
  await send(base, "/v1/auth/sign-up/email", { email, password: PASSWORD, name: "Staff" });
  const user = await admin.query<{ id: string }>(
    "update identity.users set email_verified = true where email = $1 returning id",
    [email],
  );
  userId = user.rows[0]?.id ?? "";
  await admin.query(
    "insert into tenancy.platform_admins (user_id, granted_by, reason) values ($1, 'test', 'test')",
    [userId],
  );
  const signedIn = await send(base, "/v1/auth/sign-in/email", { email, password: PASSWORD });
  cookie = signedIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
});

afterAll(async () => {
  await server.close();
  await plain.close();
  await admin.end();
  await Promise.all([redis.stop(), db.drop()]);
});

const verifier = randomBytes(32).toString("base64url");

const authorize = async (at = base) => {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: PLATFORM_MCP_CLIENT_ID,
    redirect_uri: REDIRECT,
    scope: "offline_access",
    state: "st",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: PLATFORM,
  });
  const res = await fetch(`${at}/v1/platform-auth/oauth2/authorize?${query.toString()}`, {
    headers: { cookie },
  });
  const text = await res.text();
  return { status: res.status, text };
};

const urlOf = (text: string): URL => new URL((JSON.parse(text) as { url: string }).url);

describe("platform OAuth routes", () => {
  it("serves discovery and keys, without a registration endpoint", async () => {
    const res = await fetch(`${base}${DISCOVERY}`);
    expect(res.status).toBe(200);
    const metadata = (await res.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: `${CONSOLE}/v1/platform-auth`,
      token_endpoint: `${CONSOLE}/v1/platform-auth/oauth2/token`,
    });
    expect(metadata.registration_endpoint).toBeUndefined();
    expect((await fetch(`${base}/v1/platform-auth/jwks`)).status).toBe(200);
  });

  it("sends a password session to the passkey page", async () => {
    const res = await authorize();
    expect(urlOf(res.text).pathname).toBe("/connect/platform/passkey");
  });

  it("issues a token that the Store MCP routes refuse", async () => {
    // What the passkey sign-in writes; the sign-in itself is covered in modules/identity.
    await admin.query(
      `insert into identity.passkey_verifications (session_id, user_id)
       select id, user_id from identity.sessions where user_id = $1`,
      [userId],
    );
    const consentUrl = urlOf((await authorize()).text);
    expect(consentUrl.pathname).toBe("/connect/platform/consent");
    const consent = await send(
      base,
      "/v1/platform-auth/oauth2/consent",
      { accept: true, oauth_query: consentUrl.search.slice(1) },
      { cookie },
    );
    const { url } = (await consent.json()) as { url: string };
    const res = await fetch(`${base}/v1/platform-auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: new URL(url).searchParams.get("code") ?? "",
        code_verifier: verifier,
        client_id: PLATFORM_MCP_CLIENT_ID,
        redirect_uri: REDIRECT,
        resource: PLATFORM,
      }),
    });
    expect(res.status).toBe(200);
    const { access_token } = (await res.json()) as { access_token: string };
    const lookup = await send(
      base,
      STORE_MCP_LOOKUP_PATH,
      { phone: "+94771234567" },
      { authorization: `Bearer ${access_token}` },
    );
    expect(lookup.status).toBe(404);
  });

  it("answers 404 once the user is not a platform admin", async () => {
    await admin.query(
      "update tenancy.platform_admins set revoked_at = now(), revoked_by = 'test' where user_id = $1",
      [userId],
    );
    expect((await authorize()).status).toBe(404);
  });

  it("limits authorization requests per address, and not keys or discovery", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 25; i += 1) statuses.push((await authorize()).status);
    expect(statuses).toContain(429);
    for (let i = 0; i < 25; i += 1) {
      expect((await fetch(`${base}/v1/platform-auth/jwks`)).status).toBe(200);
      expect((await fetch(`${base}${DISCOVERY}`)).status).toBe(200);
    }
  });

  it("has no platform route without PLATFORM_MCP_URL", async () => {
    expect((await authorize(plainBase)).status).toBe(404);
    for (const path of [DISCOVERY, "/v1/platform-auth/jwks", "/v1/platform-auth/get-session"]) {
      expect((await fetch(`${plainBase}${path}`)).status, path).toBe(404);
    }
    for (const path of ["oauth2/token", "oauth2/consent", "oauth2/continue", "sign-in/email"]) {
      const res = await send(plainBase, `/v1/platform-auth/${path}`, {}, { cookie });
      expect(res.status, path).toBe(404);
    }
  });
});
