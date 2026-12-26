import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import { createMcpProtectedRequestHandler } from "@better-auth/mcp";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createPlatformGrants,
  listUserMcpGrants,
  PLATFORM_GRANT_SQL,
  revokePlatformGrants,
} from "../src/index.ts";

import {
  call,
  CookieJar,
  ORIGIN,
  RP_ID,
  signedInJar,
  signUpVerified,
  startIdentity,
} from "./support/harness.ts";
import { SoftAuthenticator } from "./support/soft-authenticator.ts";

import type { IdentityPort, PlatformGrants } from "../src/index.ts";
import type { IdentityHarness } from "./support/harness.ts";
import type { AddressInfo } from "node:net";

const STORE = "http://localhost:3100/mcp";
const PLATFORM = "http://localhost:3200/mcp";
const CLIENT = "test-platform-client";
const REDIRECT = "http://127.0.0.1:8976/callback";
const VERIFIER = "v".repeat(43);
const BASE = "/v1/platform-auth";

const admins = new Set<string>();
let h: IdentityHarness;
let identity: IdentityPort;
let grants: PlatformGrants;

beforeAll(async () => {
  h = await startIdentity();
  identity = h.build({
    mcp: { resource: STORE, loginPage: "/login", consentPage: "/consent", tenantPage: "/pick" },
    platform: {
      resource: PLATFORM,
      passkeyPage: "/platform/passkey",
      consentPage: "/platform/consent",
      clientId: CLIENT,
      redirectUris: [REDIRECT],
      isPlatformAdmin: (userId) => Promise.resolve(admins.has(userId)),
    },
  });
  grants = createPlatformGrants(h.identityPool);
}, 180_000);

afterAll(async () => {
  await h.close();
});

type Server = "platform-auth" | "auth";

function send(server: Server, request: Request): Promise<Response> {
  if (server === "auth") return identity.handler(request);
  if (!identity.platformHandler) throw new Error("platform handler missing");
  return identity.platformHandler(request);
}

async function post(
  server: Server,
  path: string,
  body: unknown,
  jar?: CookieJar,
): Promise<Response> {
  const res = await send(
    server,
    new Request(`${ORIGIN}/v1/${server}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        ...(jar && { cookie: jar.header() }),
      },
      body: JSON.stringify(body),
    }),
  );
  jar?.absorb(res);
  return res;
}

async function authorize(
  jar: CookieJar | undefined,
  overrides: Record<string, string | undefined> = {},
  server: Server = "platform-auth",
) {
  const query = new URLSearchParams();
  const params: Record<string, string | undefined> = {
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    scope: "offline_access",
    state: "st",
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    resource: PLATFORM,
    ...overrides,
  };
  for (const [k, v] of Object.entries(params)) if (v !== undefined) query.set(k, v);
  const res = await send(
    server,
    new Request(`${ORIGIN}/v1/${server}/oauth2/authorize?${query.toString()}`, {
      headers: jar ? { cookie: jar.header() } : {},
    }),
  );
  return { status: res.status, location: new URL(res.headers.get("location") ?? "", ORIGIN) };
}

async function token(server: Server, form: Record<string, string>) {
  const res = await send(
    server,
    new Request(`${ORIGIN}/v1/${server}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    body: (text.startsWith("{") ? JSON.parse(text) : {}) as {
      access_token?: string;
      refresh_token?: string;
      error?: string;
    },
  };
}

const exchange = (
  server: Server,
  code: string,
  clientId = CLIENT,
  resource = PLATFORM,
): ReturnType<typeof token> =>
  token(server, {
    grant_type: "authorization_code",
    code,
    code_verifier: VERIFIER,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource,
  });

const refresh = (server: Server, refreshToken: string, clientId = CLIENT) =>
  token(server, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });

const claimsOf = (jwt: string) =>
  JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as {
    sub: string;
    iss: string;
    aud: string;
    azp: string;
    sid: string;
    exp: number;
    iat: number;
    tenant_id?: string;
  };

/** Consent on the page the authorize redirect points at; returns the code. */
async function consent(server: Server, jar: CookieJar, page: URL): Promise<string> {
  const res = await post(
    server,
    "/oauth2/consent",
    { accept: true, oauth_query: page.search.slice(1) },
    jar,
  );
  const { url } = (await res.json()) as { url: string };
  return new URL(url).searchParams.get("code") ?? "";
}

async function passkeySignIn(authenticator: SoftAuthenticator): Promise<CookieJar> {
  const jar = new CookieJar();
  const options = await call(identity, "GET", "/passkey/generate-authenticate-options", { jar });
  const { challenge } = (await options.json()) as { challenge: string };
  const res = await call(identity, "POST", "/passkey/verify-authentication", {
    body: { response: authenticator.assert(challenge) },
    jar,
  });
  expect(res.status).toBe(200);
  return jar;
}

async function sessionOf(jar: CookieJar) {
  const session = await identity.getSession(jar.sessionHeaders());
  if (!session) throw new Error("no session");
  return session;
}

/** A user with a password session and a registered passkey. */
async function person(admin = true) {
  const email = `staff-${randomBytes(6).toString("hex")}@example.test`;
  await signUpVerified(h, email);
  const password = await signedInJar(h, email);
  const { userId } = await sessionOf(password);
  if (admin) admins.add(userId);
  const authenticator = new SoftAuthenticator(RP_ID, ORIGIN);
  const options = await call(identity, "GET", "/passkey/generate-register-options", {
    jar: password,
  });
  const { challenge } = (await options.json()) as { challenge: string };
  const registered = await call(identity, "POST", "/passkey/verify-registration", {
    body: { response: authenticator.register(challenge), name: "Key" },
    jar: password,
  });
  expect(registered.status).toBe(200);
  return { userId, password, authenticator };
}

/** Passkey session, consent, code, tokens. */
async function connected() {
  const user = await person();
  const jar = await passkeySignIn(user.authenticator);
  const page = await authorize(jar);
  expect(page.location.pathname).toBe("/platform/consent");
  const res = await exchange("platform-auth", await consent("platform-auth", jar, page.location));
  expect(res.status).toBe(200);
  const access = res.body.access_token ?? "";
  return {
    ...user,
    jar,
    access,
    refreshToken: res.body.refresh_token ?? "",
    sid: claimsOf(access).sid,
  };
}

const age = (sid: string, minutes: number) =>
  h.adminPool.query(
    "update identity.passkey_verifications set verified_at = now() - make_interval(mins => $2) where session_id = $1",
    [sid, minutes],
  );

const records = async (userId: string) =>
  (
    await h.adminPool.query<{ session_id: string }>(
      "select session_id from identity.passkey_verifications where user_id = $1",
      [userId],
    )
  ).rows.map((r) => r.session_id);

async function storeClient(body: Record<string, unknown> = {}) {
  return post("auth", "/oauth2/register", {
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    ...body,
  });
}

/** What a resource server accepts: signature from this database's keys, issuer and audience. */
async function accepts(jwt: string, issuer: string, audience: string): Promise<boolean> {
  const keys = await (await call(identity, "GET", "/jwks")).text();
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json").end(keys);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const guarded = createMcpProtectedRequestHandler(
    { issuer, audience, jwksUrl: `http://127.0.0.1:${String(port)}/jwks` },
    () => Promise.resolve(new Response(null, { status: 204 })),
  );
  const res = await guarded(
    new Request(audience, { method: "POST", headers: { authorization: `Bearer ${jwt}` } }),
  );
  server.close();
  return res.status === 204;
}

describe("platform OAuth", () => {
  it("sends a password session to the passkey page without a code", async () => {
    const user = await person();
    const res = await authorize(user.password);
    expect(res.location.pathname).toBe("/platform/passkey");
    expect(res.location.searchParams.get("code")).toBeNull();
    expect(await records(user.userId)).toEqual([]);
  });

  it("sends a signed-out request to the passkey page", async () => {
    expect((await authorize(undefined)).location.pathname).toBe("/platform/passkey");
  });

  it("resumes the waiting request after a passkey sign-in", async () => {
    const user = await person();
    const waiting = await authorize(user.password);
    const jar = await passkeySignIn(user.authenticator);
    const res = await post(
      "platform-auth",
      "/oauth2/continue",
      { postLogin: true, oauth_query: waiting.location.search.slice(1) },
      jar,
    );
    const { url } = (await res.json()) as { url: string };
    expect(new URL(url, ORIGIN).pathname).toBe("/platform/consent");
  });

  it("completes code and PKCE for a passkey session, with no business in the token", async () => {
    const user = await connected();
    const claims = claimsOf(user.access);
    expect(claims).toMatchObject({
      iss: `${ORIGIN}${BASE}`,
      aud: PLATFORM,
      azp: CLIENT,
      sub: user.userId,
    });
    expect(claims.tenant_id).toBeUndefined();
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(user.sid).toBe((await sessionOf(user.jar)).sessionId);
    expect(await records(user.userId)).toEqual([user.sid]);
    expect(await grants.find(user.userId, CLIENT, user.sid)).toEqual({
      clientName: "wise-biz platform MCP",
    });
    expect(await grants.find(user.userId, CLIENT, undefined)).toBeNull();
    expect(await grants.find(user.userId, CLIENT, "not-a-session")).toBeNull();
    expect(await grants.find(user.userId, CLIENT, uuidv7())).toBeNull();
    // With the consent on file the next request needs no page.
    const again = await authorize(user.jar);
    expect(again.location.searchParams.get("code")).not.toBeNull();
  });

  it("stops at 61 minutes, also for a refreshed token", async () => {
    const user = await connected();
    await age(user.sid, 59);
    const renewed = await refresh("platform-auth", user.refreshToken);
    expect(renewed.status).toBe(200);
    const claims = claimsOf(renewed.body.access_token ?? "");
    expect(claims.sid).toBe(user.sid);
    expect(await grants.find(user.userId, CLIENT, claims.sid)).not.toBeNull();

    await age(user.sid, 61);
    expect(await grants.find(user.userId, CLIENT, claims.sid)).toBeNull();
    const late = await refresh("platform-auth", renewed.body.refresh_token ?? "");
    expect(late.status).toBe(400);
    expect(late.body.error).toBe("invalid_grant");
    expect(late.body.access_token).toBeUndefined();
    expect((await authorize(user.jar)).location.pathname).toBe("/platform/passkey");
  });

  it("issues no token when the passkey ages out between consent and code exchange", async () => {
    const user = await person();
    const jar = await passkeySignIn(user.authenticator);
    const page = await authorize(jar);
    const code = await consent("platform-auth", jar, page.location);
    await age((await sessionOf(jar)).sessionId, 61);
    expect((await exchange("platform-auth", code)).body.error).toBe("invalid_grant");
  });

  it("refuses consent on a page left open past 60 minutes", async () => {
    const user = await person();
    const jar = await passkeySignIn(user.authenticator);
    const page = await authorize(jar);
    await age((await sessionOf(jar)).sessionId, 61);
    const res = await post(
      "platform-auth",
      "/oauth2/consent",
      { accept: true, oauth_query: page.location.search.slice(1) },
      jar,
    );
    expect(res.status).toBe(404);
  });

  it("does not freshen an old session when the user signs in with a passkey elsewhere", async () => {
    const user = await connected();
    await age(user.sid, 61);
    const other = await passkeySignIn(user.authenticator);
    const otherSid = (await sessionOf(other)).sessionId;
    expect(await grants.find(user.userId, CLIENT, user.sid)).toBeNull();
    expect((await authorize(user.jar)).location.pathname).toBe("/platform/passkey");
    expect(await grants.find(user.userId, CLIENT, otherSid)).not.toBeNull();
  });

  it("refuses a deleted or expired session", async () => {
    const expired = await connected();
    await h.adminPool.query(
      "update identity.sessions set expires_at = now() - interval '1 minute' where id = $1",
      [expired.sid],
    );
    expect(await grants.find(expired.userId, CLIENT, expired.sid)).toBeNull();

    const user = await connected();
    await h.adminPool.query("delete from identity.sessions where id = $1", [user.sid]);
    expect(await grants.find(user.userId, CLIENT, user.sid)).toBeNull();
    expect(await records(user.userId)).toEqual([]);
    expect((await refresh("platform-auth", user.refreshToken)).body.error).toBe("invalid_grant");
  });

  it("ends platform access at sign-out", async () => {
    const user = await connected();
    expect((await post("auth", "/sign-out", {}, user.jar)).status).toBe(200);
    expect(await grants.find(user.userId, CLIENT, user.sid)).toBeNull();
    expect(await records(user.userId)).toEqual([]);
    expect((await refresh("platform-auth", user.refreshToken)).body.error).toBe("invalid_grant");
  });

  it("works without the store server", async () => {
    const alone = h.build({
      platform: {
        resource: PLATFORM,
        passkeyPage: "/platform/passkey",
        consentPage: "/platform/consent",
        clientId: CLIENT,
        redirectUris: [REDIRECT],
        isPlatformAdmin: () => Promise.resolve(true),
      },
    });
    const res = await alone.platformHandler?.(new Request(`${ORIGIN}${BASE}/jwks`));
    expect(res?.status).toBe(200);
  });

  it("refuses a disabled client", async () => {
    const user = await connected();
    const set = (disabled: boolean) =>
      h.adminPool.query("update identity.oauth_clients set disabled = $2 where client_id = $1", [
        CLIENT,
        disabled,
      ]);
    await set(true);
    try {
      expect(await grants.find(user.userId, CLIENT, user.sid)).toBeNull();
    } finally {
      await set(false);
    }
  });

  it("answers 404 to a signed-in user who is not a platform admin", async () => {
    const user = await person(false);
    expect((await authorize(user.password)).status).toBe(404);
    const jar = await passkeySignIn(user.authenticator);
    expect((await authorize(jar)).status).toBe(404);

    const staff = await person();
    const staffJar = await passkeySignIn(staff.authenticator);
    const page = await authorize(staffJar);
    for (const [path, body] of [
      ["/oauth2/consent", { accept: true }],
      ["/oauth2/continue", { postLogin: true }],
    ] as const) {
      const res = await post(
        "platform-auth",
        path,
        { ...body, oauth_query: page.location.search.slice(1) },
        jar,
      );
      expect(res.status).toBe(404);
    }
  });

  it("stops renewing once the admin role is gone", async () => {
    const user = await connected();
    admins.delete(user.userId);
    expect((await refresh("platform-auth", user.refreshToken)).body.error).toBe("invalid_grant");
  });

  it("refuses a client that registered itself at the store issuer", async () => {
    const user = await person();
    const jar = await passkeySignIn(user.authenticator);
    const { client_id: id } = (await (await storeClient()).json()) as { client_id: string };
    for (const overrides of [
      { client_id: id },
      { client_id: id, resource: undefined },
      { client_id: id, resource: STORE },
      { resource: undefined },
      { resource: STORE },
    ]) {
      expect((await authorize(jar, overrides)).status).toBe(404);
    }
    expect((await exchange("platform-auth", "any", id)).status).toBe(404);

    // Consent here takes this client only, whichever issuer signed the query.
    await identity.setActiveTenant((await sessionOf(jar)).sessionId, user.userId, uuidv7());
    const page = await authorize(jar, { client_id: id, resource: STORE, scope: "openid" }, "auth");
    expect(page.location.pathname).toBe("/consent");
    const res = await post(
      "platform-auth",
      "/oauth2/consent",
      { accept: true, oauth_query: page.location.search.slice(1) },
      jar,
    );
    expect(res.status).toBe(404);

    const linked = await storeClient({ resources: [PLATFORM] });
    expect(linked.status).toBe(400);
  });

  it("keeps the two issuers' codes and tokens apart", async () => {
    const user = await connected();
    const tenantId = uuidv7();
    await identity.setActiveTenant(user.sid, user.userId, tenantId);

    // The platform client at the store issuer gets nothing the platform side accepts.
    const storePage = await authorize(user.jar, {}, "auth");
    const code = await consent("auth", user.jar, storePage.location);
    const stolen = await exchange("platform-auth", code);
    expect(stolen.body.error).toBe("invalid_grant");
    const storePageAgain = await authorize(user.jar, {}, "auth");
    const viaStore = await exchange("auth", storePageAgain.location.searchParams.get("code") ?? "");
    const storeIssued = viaStore.body.access_token ?? "";
    expect(claimsOf(storeIssued).aud).toBe(PLATFORM);

    const { client_id: id } = (await (await storeClient()).json()) as { client_id: string };
    const own = await authorize(
      user.jar,
      { client_id: id, resource: STORE, scope: "openid" },
      "auth",
    );
    const storeToken =
      (await exchange("auth", await consent("auth", user.jar, own.location), id, STORE)).body
        .access_token ?? "";

    const platformIssuer = `${ORIGIN}${BASE}`;
    const storeIssuer = `${ORIGIN}/v1/auth`;
    expect(await accepts(user.access, platformIssuer, PLATFORM)).toBe(true);
    expect(await accepts(storeToken, storeIssuer, STORE)).toBe(true);
    expect(await accepts(user.access, storeIssuer, STORE)).toBe(false);
    expect(await accepts(storeToken, platformIssuer, PLATFORM)).toBe(false);
    expect(await accepts(storeIssued, platformIssuer, PLATFORM)).toBe(false);
  });

  it("serves only the OAuth and key routes", async () => {
    for (const path of [
      "/sign-in/email",
      "/sign-up/email",
      "/request-password-reset",
      "/reset-password",
      "/passkey/verify-authentication",
      "/passkey/generate-authenticate-options",
      "/two-factor/send-otp",
      "/two-factor/verify-otp",
      "/sign-out",
      "/oauth2/register",
      "/oauth2/revoke",
      "/oauth2/introspect",
      "/oauth2/create-client",
      "/oauth2/update-consent",
    ]) {
      expect((await post("platform-auth", path, {})).status, path).toBe(404);
    }
    for (const path of ["/get-session", "/token", "/.well-known/openid-configuration"]) {
      const res = await send("platform-auth", new Request(`${ORIGIN}${BASE}${path}`));
      expect(res.status, path).toBe(404);
    }
    expect((await send("platform-auth", new Request(`${ORIGIN}${BASE}/jwks`))).status).toBe(200);
    const discovery = await send(
      "platform-auth",
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server${BASE}`),
    );
    expect(await discovery.json()).toMatchObject({ issuer: `${ORIGIN}${BASE}` });
    expect(h.identity.platformHandler).toBeUndefined();
  });

  it("drops platform grants on their own, outside every business list", async () => {
    const user = await connected();
    expect(await listUserMcpGrants(h.identityPool, user.userId)).toEqual([]);
    await revokePlatformGrants(h.identityPool, user.userId);
    expect(await grants.find(user.userId, CLIENT, user.sid)).toBeNull();
    const left = await h.adminPool.query(
      `select 1 from identity.oauth_consents where user_id = $1
       union all select 1 from identity.oauth_refresh_tokens where user_id = $1`,
      [user.userId],
    );
    expect(left.rowCount).toBe(0);
    expect((await refresh("platform-auth", user.refreshToken)).status).toBe(400);
  });

  it("reads a grant through indexes only", async () => {
    const client = await h.adminPool.connect();
    try {
      await client.query("set enable_seqscan = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(`explain ${PLATFORM_GRANT_SQL}`, [
        uuidv7(),
        "client",
        uuidv7(),
      ]);
      const text = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(text).toContain("oauth_consents_grant_idx");
      expect(text).not.toContain("Seq Scan");
    } finally {
      await client.query("reset enable_seqscan");
      client.release();
    }
  });
});
