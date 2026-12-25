import { join } from "node:path";

import { migrate } from "@wise-biz/db";
import { startRedis, testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startServer } from "../src/server.ts";

import { onFreePort } from "./helpers.ts";

import type { RunningServer } from "../src/server.ts";
import type { RedisHarness, TestDatabase } from "@wise-biz/testing/containers";

/** The OAuth routes of the Store MCP (ADR 0049) through the production wiring. */
const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const CONSOLE = "http://localhost:3000";
const DISCOVERY = "/.well-known/oauth-authorization-server/v1/auth";

let redis: RedisHarness;
let db: TestDatabase;
let server: RunningServer;
let plain: RunningServer;
let base: string;
let plainBase: string;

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
      TRUST_PROXY_HOPS: "1",
      PORT: port,
      ...extra,
    }),
  );

beforeAll(async () => {
  [redis, db] = await Promise.all([startRedis(), testDatabase()]);
  await migrate(
    db.url("migrator"),
    ["infra", "audit", "identity", "tenancy", "shortlinks"].map((module) => ({
      module,
      dir: join(modulesDir, module, "migrations"),
    })),
  );
  server = await boot({ STORE_MCP_URL: "http://localhost:3003/mcp" });
  plain = await boot({});
  base = `http://127.0.0.1:${String(server.port)}`;
  plainBase = `http://127.0.0.1:${String(plain.port)}`;
});
afterAll(async () => {
  await server.close();
  await plain.close();
  await Promise.all([redis.stop(), db.drop()]);
});

const register = (ip: string, at = base) =>
  fetch(`${at}/v1/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({
      client_name: "Test MCP client",
      redirect_uris: ["http://127.0.0.1:8976/callback"],
      token_endpoint_auth_method: "none",
    }),
  });

describe("Store MCP OAuth routes", () => {
  it("serves the authorization server discovery document at the root", async () => {
    const res = await fetch(`${base}${DISCOVERY}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      issuer: `${CONSOLE}/v1/auth`,
      authorization_endpoint: `${CONSOLE}/v1/auth/oauth2/authorize`,
      registration_endpoint: `${CONSOLE}/v1/auth/oauth2/register`,
    });
  });

  it("sends a signed-out authorize request to the console picker page", async () => {
    const client = (await (await register("203.0.113.10")).json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "http://127.0.0.1:8976/callback",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
    });
    const res = await fetch(`${base}/v1/auth/oauth2/authorize?${query.toString()}`, {
      redirect: "manual",
    });
    // A fetch gets the redirect as JSON; a browser navigation gets the same URL as a 302.
    const { url } = (await res.json()) as { url: string };
    const location = new URL(url);
    expect(`${location.origin}${location.pathname}`).toBe(`${CONSOLE}/connect/business`);
  });

  it("limits registration per client address", async () => {
    for (let i = 0; i < 5; i += 1) expect((await register("203.0.113.20")).status).toBe(201);
    const over = await register("203.0.113.20");
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).not.toBeNull();
    expect((await register("203.0.113.21")).status).toBe(201);
  });

  it("is absent without STORE_MCP_URL", async () => {
    expect((await fetch(`${plainBase}${DISCOVERY}`)).status).toBe(404);
    expect((await register("203.0.113.30", plainBase)).status).toBe(404);
  });

  it("refuses registration when the limiter is unavailable", async () => {
    await redis.stop();
    expect((await register("203.0.113.40")).status).toBe(503);
  });
});
