import { createHash, randomBytes } from "node:crypto";

import { createPool, findGlobalSchemaLeaks, withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createOAuthGrants,
  listMcpGrants,
  listUserMcpGrants,
  OAUTH_GRANT_SQL,
  revokeMcpGrant,
} from "../src/index.ts";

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

async function authorize(jar: CookieJar, clientId: string, scope = "openid"): Promise<URL> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope,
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
    // This client registered without a name; apps/mcp-store covers a named one.
    expect(await grants.find(user.userId, clientId, tenantId)).toEqual({ clientName: null });
    expect(await grants.find(user.userId, clientId, uuidv7())).toBeNull();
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

const tokenRequest = (body: Record<string, string>): Promise<Response> =>
  identity.handler(
    new Request(`${ORIGIN}/v1/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    }),
  );

/** The whole flow for one user and business: register, consent, exchange the code. */
async function connect(user: Awaited<ReturnType<typeof signedIn>>, tenantId: string) {
  await identity.setActiveTenant(user.sessionId, user.userId, tenantId);
  const clientId = await register();
  const page = await authorize(user.jar, clientId, "openid offline_access");
  const consent = await call(identity, "POST", "/oauth2/consent", {
    jar: user.jar,
    body: { accept: true, oauth_query: page.search.slice(1) },
  });
  const { url } = (await consent.json()) as { url: string };
  const res = await tokenRequest({
    grant_type: "authorization_code",
    code: new URL(url).searchParams.get("code") ?? "",
    code_verifier: VERIFIER,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: RESOURCE,
  });
  const { refresh_token } = (await res.json()) as { refresh_token: string };
  return { clientId, refreshToken: refresh_token };
}

const refresh = (g: { clientId: string; refreshToken: string }) =>
  tokenRequest({
    grant_type: "refresh_token",
    refresh_token: g.refreshToken,
    client_id: g.clientId,
    resource: RESOURCE,
  });

const inTenant = <T>(tenantId: string, fn: Parameters<typeof withTenantTx<T>>[2]): Promise<T> =>
  withTenantTx(h.appPool, { tenantId, requestId: uuidv7() }, fn);

const list = (tenantId: string, ownerId: string | null) =>
  inTenant(tenantId, (tx) => listMcpGrants(tx, { ownerId, limit: 50 }));

describe("connected MCP clients", () => {
  it("lists a business's grants, all of them or one person's", async () => {
    const [a, b] = [await signedIn(), await signedIn()];
    const [shop, other] = [uuidv7(), uuidv7()];
    const mine = await connect(a, shop);
    const theirs = await connect(b, shop);
    await connect(a, other);

    const all = await list(shop, null);
    expect(all.map((g) => g.clientId)).toEqual([theirs.clientId, mine.clientId]);
    expect(all[0]).toMatchObject({ userId: b.userId, userName: "Test User" });
    expect((await list(shop, a.userId)).map((g) => g.clientId)).toEqual([mine.clientId]);
    const page = await inTenant(shop, (tx) =>
      listMcpGrants(tx, { ownerId: null, limit: 50, after: all[0]?.grantId }),
    );
    expect(page.map((g) => g.clientId)).toEqual([mine.clientId]);
  });

  it("revoke removes one user's grant for one business, and its refresh tokens", async () => {
    const user = await signedIn();
    const bystander = await signedIn();
    const [shop, other] = [uuidv7(), uuidv7()];
    const gone = await connect(user, shop);
    const elsewhere = await connect(user, other);
    const peer = await connect(bystander, shop);
    const grantId = (await list(shop, user.userId))[0]?.grantId ?? "";

    const revoked = await inTenant(shop, (tx) =>
      revokeMcpGrant(tx, { grantId, ownerId: user.userId }),
    );

    expect(revoked).toMatchObject({ clientId: gone.clientId, userId: user.userId });
    const grants = createOAuthGrants(h.identityPool);
    expect(await grants.isActive(user.userId, gone.clientId, shop)).toBe(false);
    expect((await refresh(gone)).status).toBe(400);
    expect((await refresh(elsewhere)).status).toBe(200);
    expect((await refresh(peer)).status).toBe(200);
  });

  it("does not revoke another person's or another business's grant", async () => {
    const owner = await signedIn();
    const shop = uuidv7();
    const g = await connect(owner, shop);
    const grantId = (await list(shop, null))[0]?.grantId ?? "";

    const asStranger = inTenant(shop, (tx) => revokeMcpGrant(tx, { grantId, ownerId: uuidv7() }));
    expect(await asStranger).toBeNull();
    const fromElsewhere = inTenant(uuidv7(), (tx) =>
      revokeMcpGrant(tx, { grantId, ownerId: null }),
    );
    expect(await fromElsewhere).toBeNull();
    expect((await refresh(g)).status).toBe(200);
  });

  it("gives wb_app the two functions and nothing in the identity schema", async () => {
    expect(await findGlobalSchemaLeaks(h.adminPool, ["identity"])).toEqual([]);
    await expect(h.appPool.query("select 1 from identity.oauth_consents")).rejects.toThrow(
      /permission denied/,
    );
    expect(
      await h.appPool.query("select * from identity_api.list_mcp_grants(null, null, 5)"),
    ).toEqual(expect.objectContaining({ rows: [] }));
  });

  it("reports when the client last got a token, through an index", async () => {
    const user = await signedIn();
    const shop = uuidv7();
    const g = await connect(user, shop);
    expect((await list(shop, null))[0]?.lastUsedAt).toBeInstanceOf(Date);
    // Token times are whole seconds: age the first one so the refresh is visibly newer.
    await h.adminPool.query(
      "update identity.oauth_refresh_tokens set created_at = created_at - interval '1 hour' where user_id = $1",
      [user.userId],
    );
    const first = (await list(shop, null))[0]?.lastUsedAt;
    await refresh(g);
    const later = (await list(shop, null))[0]?.lastUsedAt;
    expect(later?.getTime()).toBeGreaterThan(first?.getTime() ?? Infinity);

    await h.adminPool.query("delete from identity.oauth_refresh_tokens where user_id = $1", [
      user.userId,
    ]);
    expect((await list(shop, null))[0]?.lastUsedAt).toBeNull();

    const client = await h.adminPool.connect();
    try {
      await client.query("set enable_seqscan = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(
        `explain select max(created_at) from identity.oauth_refresh_tokens
          where user_id = $1 and client_id = 'c' and reference_id = 'r'`,
        [user.userId],
      );
      expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain(
        "oauth_refresh_tokens_grant_idx",
      );
    } finally {
      await client.query("reset enable_seqscan");
      client.release();
    }
  });

  it("lists one person's grants across businesses", async () => {
    const user = await signedIn();
    const [shop, other] = [uuidv7(), uuidv7()];
    await connect(user, shop);
    await connect(user, other);
    const refs = await listUserMcpGrants(h.identityPool, user.userId);
    expect(refs.map((r) => r.tenantId).sort()).toEqual([shop, other].sort());
  });

  it("has no consent delete route of its own: revoking goes through the audited API", async () => {
    const user = await signedIn();
    const shop = uuidv7();
    await connect(user, shop);
    const res = await call(identity, "POST", "/oauth2/delete-consent", {
      jar: user.jar,
      body: { id: (await list(shop, null))[0]?.grantId },
    });
    expect(res.status).toBe(404);
    expect(await list(shop, null)).toHaveLength(1);
  });

  it("tells the caller when a password was reset", async () => {
    const reset: string[] = [];
    const notified = h.build({
      onPasswordReset: (userId) => {
        reset.push(userId);
        return Promise.resolve();
      },
    });
    const user = await signedIn();
    const token = randomBytes(24).toString("base64url");
    await h.adminPool.query(
      `insert into identity.verifications (identifier, value, expires_at)
       values ($1, $2, now() + interval '5 minutes')`,
      [`reset-password:${token}`, user.userId],
    );
    const res = await call(notified, "POST", "/reset-password", {
      body: { token, newPassword: "Another-Horse-Battery-7" },
    });
    expect(res.status).toBe(200);
    expect(reset).toEqual([user.userId]);
  });

  it("gives the Store MCP role the grant read and nothing else", async () => {
    const mcp = createPool(h.db.url("mcp"), { max: 1 });
    try {
      expect(await createOAuthGrants(mcp).find(uuidv7(), "c", uuidv7())).toBeNull();
      const denied = [
        "select 1 from identity.users",
        "select 1 from identity.sessions",
        "select 1 from identity.accounts",
        "select 1 from identity.jwks",
        "select client_secret from identity.oauth_clients",
        "insert into identity.users (name, email) values ('x', 'x@example.test')",
        "update identity.users set name = 'x'",
        "delete from identity.oauth_consents",
        "update identity.oauth_clients set disabled = false",
      ];
      for (const sql of denied) {
        await expect(mcp.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    } finally {
      await mcp.end();
    }
  });

  it("lists a business's grants through the reference index", async () => {
    const client = await h.adminPool.connect();
    try {
      const fn = await client.query<{ prosrc: string }>(
        "select prosrc from pg_proc where proname = 'list_mcp_grants'",
      );
      const sql = (fn.rows[0]?.prosrc ?? "")
        .replaceAll("p_owner", "$1::uuid")
        .replaceAll("p_after", "$2::uuid")
        .replaceAll("p_limit", "$3::int");
      await client.query("set enable_seqscan = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(`explain ${sql}`, [null, null, 50]);
      expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain(
        "oauth_consents_reference_idx",
      );
    } finally {
      await client.query("reset enable_seqscan");
      client.release();
    }
  });
});
