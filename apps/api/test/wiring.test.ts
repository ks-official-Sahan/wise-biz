import { join } from "node:path";

import { createPool, migrate } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { startRedis, testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startServer } from "../src/server.ts";

import { onFreePort } from "./helpers.ts";

import type { RunningServer } from "../src/server.ts";
import type { RedisHarness, TestDatabase } from "@wise-biz/testing/containers";

/**
 * Smoke test of the production wiring only (identity <- tenancy <- kernel through startServer). The full
 * acceptance flow lives in identity-tenancy.e2e.test.ts.
 */
const modulesDir = join(import.meta.dirname, "..", "..", "..", "modules");
const ORIGIN = "http://localhost:3000";

let redis: RedisHarness;
let db: TestDatabase;
let server: RunningServer;
let identityPool: ReturnType<typeof createPool>;
let base: string;

beforeAll(async () => {
  [redis, db] = await Promise.all([startRedis(), testDatabase()]);
  await migrate(
    db.url("migrator"),
    ["infra", "audit", "identity", "tenancy", "shortlinks", "billing"].map((module) => ({
      module,
      dir: join(modulesDir, module, "migrations"),
    })),
  );
  identityPool = createPool(db.url("identity"), { max: 2 });
  server = await onFreePort((port) =>
    startServer({
      NODE_ENV: "test",
      LOG_LEVEL: "fatal",
      DATABASE_URL: db.url("app"),
      DATABASE_IDENTITY_URL: db.url("identity"),
      DATABASE_PLATFORM_URL: db.url("platform"),
      AUTH_SECRET: "wiring-test-secret-".padEnd(40, "x"),
      AUTH_URL: "http://localhost:3001",
      MAIL_FROM: "no-reply@wise-biz.local",
      INVITE_SECRET: "wiring-invite-secret-".padEnd(40, "x"),
      PIN_PEPPER: "wiring-pin-pepper-".padEnd(40, "x"),
      CUSTOMER_KEK: "wiring-customer-kek-".padEnd(43, "x"),
      STOREFRONT_SHOPPER_SECRET: "wiring-shopper-secret-".padEnd(40, "x"),
      STORAGE_BUCKET: "test-bucket",
      STORAGE_ACCESS_KEY_ID: "test-access",
      STORAGE_SECRET_ACCESS_KEY: "test-secret-not-real",
      CONSOLE_URL: "http://localhost:3001",
      CORS_ORIGINS: ORIGIN,
      REDIS_URL: redis.url,
      PAYMENT_LINK_BASE_URL: "https://pay.example.test/",
      PORT: port,
    }),
  );
  base = `http://127.0.0.1:${String(server.port)}`;
});
afterAll(async () => {
  await server.close();
  await identityPool.end();
  await Promise.all([redis.stop(), db.drop()]);
});

const userIdOf = async (email: string): Promise<string | undefined> =>
  (
    await identityPool.query<{ id: string }>("select id from identity.users where email = $1", [
      email,
    ])
  ).rows[0]?.id;

describe("production wiring", () => {
  it("sign-up -> create business -> /me/tenants -> switch, with the real cookie and guards", async () => {
    const json = { "content-type": "application/json", origin: ORIGIN };
    const email = `wiring-${uuidv7()}@example.com`;
    const up = await fetch(`${base}/v1/auth/sign-up/email`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ name: "Wire", email, password: "correct-horse-battery-staple-91" }),
    });
    expect(up.status).toBe(200);
    // Sign-up never signs in: the account must verify its email first. Mark it verified through the identity pool
    // (the mailer has no provider in this test), then sign in for the session cookie.
    expect(up.headers.get("set-cookie")).toBeNull();
    await identityPool.query("update identity.users set email_verified = true where email = $1", [
      email,
    ]);
    const signIn = await fetch(`${base}/v1/auth/sign-in/email`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ email, password: "correct-horse-battery-staple-91" }),
    });
    expect(signIn.status).toBe(200);
    const setCookie = signIn.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^__Host-wb_session=/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).not.toMatch(/domain=/i);
    const cookie = setCookie.split(";")[0] ?? "";

    const tenantId = uuidv7();
    const create = await fetch(`${base}/v1/tenancy/tenants`, {
      method: "POST",
      headers: { ...json, cookie, "idempotency-key": `k-${uuidv7()}` },
      body: JSON.stringify({
        tenantId,
        name: "Wire Co",
        branch: {
          name: "Main",
          kind: "store",
          timezone: "Asia/Colombo",
          currency: "LKR",
          taxRegion: "LK",
        },
      }),
    });
    expect(create.status).toBe(201);

    const mine = await fetch(`${base}/v1/tenancy/me/tenants`, { headers: { cookie } });
    expect(mine.status).toBe(200);
    expect(((await mine.json()) as { tenants: { tenantId: string }[] }).tenants[0]?.tenantId).toBe(
      tenantId,
    );

    const evil = await fetch(`${base}/v1/tenancy/switch`, {
      method: "POST",
      headers: { ...json, cookie, origin: "https://evil.example" },
      body: JSON.stringify({ tenantId }),
    });
    expect(evil.status).toBe(403);
    const ok = await fetch(`${base}/v1/tenancy/switch`, {
      method: "POST",
      headers: { ...json, cookie },
      body: JSON.stringify({ tenantId }),
    });
    expect(ok.status).toBe(204);

    // Platform staff: the routes answer through the wb_platform pool (features are invisible to any other role here).
    const staffDb = createPool(db.url("migrator"), { max: 1 });
    const staffGet = (path: string) =>
      fetch(`${base}/v1/platform/${path}`, { headers: { cookie } });
    const refused = async (path: string) => {
      const res = await staffGet(path);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "PASSKEY_REQUIRED" });
    };
    try {
      // Not an admin yet: 404, with no hint about the passkey rule.
      expect((await staffGet("session")).status).toBe(404);
      await staffDb.query(
        `insert into tenancy.platform_admins (user_id, reason, granted_by)
         select $1, 'wiring test', 'test'`,
        [await userIdOf(email)],
      );
      // A password sign-in is not enough, on kernel and module routes alike.
      for (const path of ["session", "billing/plans", "dead-letters"]) await refused(path);
      await staffDb.query(
        `insert into identity.passkey_verifications (session_id, user_id, verified_at)
         select id, user_id, now() - interval '61 minutes' from identity.sessions where user_id = $1`,
        [await userIdOf(email)],
      );
      await refused("session");
      await staffDb.query(
        "update identity.passkey_verifications set verified_at = now() where user_id = $1",
        [await userIdOf(email)],
      );
    } finally {
      await staffDb.end();
    }
    const plans = await staffGet("billing/plans");
    expect(plans.status).toBe(200);
    const listed = (await plans.json()) as { items: { code: string; features: unknown[] }[] };
    expect(listed.items.find((p) => p.code === "trial")?.features.length).toBeGreaterThan(0);
    const dead = await staffGet("dead-letters");
    expect(dead.status).toBe(200);

    const anon = await fetch(`${base}/v1/tenancy/me/tenants`);
    expect(anon.status).toBe(401);
  });

  it("PAYMENT_LINK_BASE_URL mounts the public pay-link page outside the API CSP", async () => {
    const res = await fetch(`${base}/p/01ARZ3NDEKTSV4RRFFQ69G5FAV`);
    expect(res.status).toBe(404);
    // The page's own headers, not the API's JSON 404: proves the shortlinks pay routes are mounted.
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(res.headers.get("content-type")).toContain("text/html");
  });
});
