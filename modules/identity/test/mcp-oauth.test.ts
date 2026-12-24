import { createHash, randomBytes } from "node:crypto";

import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createOAuthGrants, OAUTH_GRANT_SQL } from "../src/index.ts";

import { call, ORIGIN, signedInJar, signUpVerified, startIdentity } from "./support/harness.ts";

import type { IdentityPort } from "../src/index.ts";
import type { CookieJar, IdentityHarness } from "./support/harness.ts";

const RESOURCE = "http://localhost:3100/mcp";
const REDIRECT = "http://127.0.0.1:8976/callback";
const VERIFIER = "v".repeat(43);

let h: IdentityHarness;
let identity: IdentityPort;

beforeAll(async () => {
  h = await startIdentity();
  identity = h.build({
    mcp: { resource: RESOURCE, loginPage: "/login", consentPage: "/consent", tenantPage: "/pick" },
  });
}, 180_000);

afterAll(async () => {
  await h.close();
});

async function register(): Promise<string> {
  const res = await call(identity, "POST", "/oauth2/register", {
    body: { redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
  });
  expect(res.status).toBeLessThan(300);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function authorize(jar: CookieJar, clientId: string): Promise<URL> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "openid",
    state: "st",
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const res = await call(identity, "GET", `/oauth2/authorize?${query.toString()}`, { jar });
  return new URL(res.headers.get("location") ?? "", ORIGIN);
}

async function signedIn() {
  const email = `mcp-${randomBytes(6).toString("hex")}@example.test`;
  await signUpVerified(h, email);
  const jar = await signedInJar(h, email);
  const session = await identity.getSession(jar.sessionHeaders());
  if (!session) throw new Error("no session");
  return { jar, userId: session.userId, sessionId: session.sessionId };
}

describe("OAuth for MCP clients", () => {
  it("binds the grant and the access token to the session's active business", async () => {
    const user = await signedIn();
    const clientId = await register();

    expect((await authorize(user.jar, clientId)).pathname).toBe("/pick");

    const tenantId = uuidv7();
    await identity.setActiveTenant(user.sessionId, user.userId, tenantId);
    const consentPage = await authorize(user.jar, clientId);
    expect(consentPage.pathname).toBe("/consent");

    const consent = await call(identity, "POST", "/oauth2/consent", {
      jar: user.jar,
      body: { accept: true, oauth_query: consentPage.search.slice(1) },
    });
    const { url } = (await consent.json()) as { url: string };
    const res = await identity.handler(
      new Request(`${ORIGIN}/v1/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: new URL(url).searchParams.get("code") ?? "",
          code_verifier: VERIFIER,
          client_id: clientId,
          redirect_uri: REDIRECT,
          resource: RESOURCE,
        }),
      }),
    );
    const { access_token } = (await res.json()) as { access_token: string };
    const claims = JSON.parse(
      Buffer.from(access_token.split(".")[1] ?? "", "base64url").toString(),
    ) as Record<string, unknown>;
    expect(claims.tenant_id).toBe(tenantId);
    expect(claims.sub).toBe(user.userId);

    const grants = createOAuthGrants(h.identityPool);
    expect(await grants.isActive(user.userId, clientId, tenantId)).toBe(true);
    expect(await grants.isActive(user.userId, clientId, uuidv7())).toBe(false);
    await h.adminPool.query("update identity.oauth_clients set disabled = true");
    expect(await grants.isActive(user.userId, clientId, tenantId)).toBe(false);
  });

  it("has no OAuth routes unless configured", async () => {
    const res = await call(h.identity, "POST", "/oauth2/register", {
      body: { redirect_uris: [REDIRECT] },
    });
    expect(res.status).toBe(404);
  });

  it("reads a grant through its index", async () => {
    const client = await h.adminPool.connect();
    try {
      await client.query("set enable_seqscan = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(`explain ${OAUTH_GRANT_SQL}`, [
        uuidv7(),
        "client",
        uuidv7(),
      ]);
      const text = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(text).toContain("oauth_consents_grant_idx");
    } finally {
      await client.query("reset enable_seqscan");
      client.release();
    }
  });
});
