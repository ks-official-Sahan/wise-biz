import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { join } from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createPool, migrate } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { createCaptureMailer } from "@wise-biz/mailer";
import { createIdentity, createOAuthGrants } from "@wise-biz/module-identity";
import { createTenancyPorts } from "@wise-biz/module-tenancy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { authEndpoints, createStoreMcp } from "../src/app.ts";

import type { StoreMcpDeps } from "../src/app.ts";
import type { IdentityPort } from "@wise-biz/module-identity";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const AUTH = "http://localhost:3000";
const ISSUER = `${AUTH}/v1/auth`;
const MCP = "http://localhost:3100/mcp";
/** A second MCP server on the same authorization server: MCP's tokens are not for it. */
const OTHER_MCP = "http://localhost:3101/mcp";
const REDIRECT = "http://127.0.0.1:8976/callback";
const PASSWORD = "Correct-Horse-Battery-9";
const modules = join(import.meta.dirname, "..", "..", "..", "modules");

let db: TestDatabase;
let identityPool: pg.Pool;
let appPool: pg.Pool;
let admin: pg.Pool;
let identity: IdentityPort;
let app: (req: Request) => Promise<Response>;
let otherApp: (req: Request) => Promise<Response>;
let deps: Omit<StoreMcpDeps, "resource">;
const mailer = createCaptureMailer();
const logged: unknown[] = [];
const refreshTokens = new Map<string, string>();

/** Every HTTP call in the test (MCP client, JWKS fetch) is routed in-process by origin. */
function route(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const { origin } = new URL(req.url);
  if (origin === AUTH) return identity.handler(req);
  if (origin === new URL(MCP).origin) return app(req);
  if (origin === new URL(OTHER_MCP).origin) return otherApp(req);
  return Promise.reject(new Error(`unexpected request to ${origin}`));
}

interface User {
  userId: string;
  sessionId: string;
  cookie: string;
}

const authPost = (path: string, body: unknown, cookie?: string): Promise<Response> =>
  route(`${ISSUER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: AUTH, ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });

async function signedInUser(): Promise<User> {
  const email = `u-${randomBytes(6).toString("hex")}@example.test`;
  await authPost("/sign-up/email", { email, password: PASSWORD, name: "Test User" });
  const link = await vi.waitFor(() => {
    const url = mailer.sent.find((m) => m.to === email)?.text.match(/http\S+verify-email\S+/)?.[0];
    if (!url) throw new Error("no verification mail yet");
    return url;
  });
  await route(link);
  const res = await authPost("/sign-in/email", { email, password: PASSWORD });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const session = await identity.getSession(new Headers({ cookie }));
  if (!session) throw new Error(`sign-in failed: ${String(res.status)}`);
  return { userId: session.userId, sessionId: session.sessionId, cookie };
}

async function businessFor(user: User): Promise<string> {
  const tenantId = uuidv7();
  await admin.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'Test Shop')", [
    tenantId,
  ]);
  await admin.query("insert into tenancy.memberships (tenant_id, user_id) values ($1, $2)", [
    tenantId,
    user.userId,
  ]);
  await identity.setActiveTenant(user.sessionId, user.userId, tenantId);
  return tenantId;
}

async function register(): Promise<string> {
  const res = await authPost("/oauth2/register", {
    client_name: "Test MCP client",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
  });
  expect(res.status).toBeLessThan(300);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** Where the authorize step sends the browser. */
async function authorize(user: User, clientId: string, verifier: string, resource: string) {
  const url = new URL(`${ISSUER}/oauth2/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "openid offline_access",
    state: "st",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
  }).toString();
  const res = await route(url, { headers: { cookie: user.cookie } });
  return new URL(res.headers.get("location") ?? "", AUTH);
}

/** Authorization code + PKCE, with the user accepting on the consent page. */
async function accessToken(user: User, clientId: string, resource = MCP): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const consentPage = await authorize(user, clientId, verifier, resource);
  expect(consentPage.pathname).toBe("/consent");
  const consent = await authPost(
    "/oauth2/consent",
    { accept: true, oauth_query: consentPage.search.slice(1) },
    user.cookie,
  );
  const { url } = (await consent.json()) as { url: string };
  const res = await route(`${ISSUER}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: new URL(url).searchParams.get("code") ?? "",
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
      resource,
    }),
  });
  expect(res.status).toBe(200);
  const tokens = (await res.json()) as { access_token: string; refresh_token: string };
  refreshTokens.set(clientId, tokens.refresh_token);
  return tokens.access_token;
}

async function grantedUser() {
  const user = await signedInUser();
  const tenantId = await businessFor(user);
  const clientId = await register();
  return { user, tenantId, clientId, token: await accessToken(user, clientId) };
}

const mcpPost = (token?: string, url = MCP): Promise<Response> =>
  route(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP), {
      fetch: route,
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

beforeAll(async () => {
  db = await testDatabase();
  await migrate(
    db.url("migrator"),
    ["infra", "identity", "tenancy"].map((m) => ({
      module: m,
      dir: join(modules, m, "migrations"),
    })),
  );
  identityPool = createPool(db.url("identity"), { max: 4 });
  appPool = createPool(db.url("app"), { max: 4 });
  admin = createPool(db.url("admin"), { max: 2 });
  identity = createIdentity({
    pool: identityPool,
    secret: randomBytes(32).toString("hex"),
    baseURL: AUTH,
    trustedOrigins: [AUTH],
    mailer,
    consoleUrl: AUTH,
    logger: { error: () => undefined },
    rpId: "localhost",
    rpOrigins: [AUTH],
    mcp: { resource: MCP, loginPage: "/login", consentPage: "/consent", tenantPage: "/pick" },
  });
  deps = {
    issuer: ISSUER,
    jwksUrl: `${ISSUER}/jwks`,
    grants: createOAuthGrants(identityPool),
    memberships: createTenancyPorts(appPool),
    logger: { error: (o: unknown) => void logged.push(o) },
  };
  app = createStoreMcp({ ...deps, resource: MCP });
  otherApp = createStoreMcp({ ...deps, resource: OTHER_MCP });
  vi.stubGlobal("fetch", route);
}, 180_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await Promise.all([identityPool.end(), appPool.end(), admin.end()]);
  await db.drop();
});

describe("discovery", () => {
  it("the 401 challenge leads to the resource metadata, then to the authorization server", async () => {
    const res = await mcpPost();
    expect(res.status).toBe(401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(
      res.headers.get("www-authenticate") ?? "",
    )?.[1];
    const resource = (await (await route(metadataUrl ?? "")).json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(resource.resource).toBe(MCP);
    const issuer = new URL(resource.authorization_servers[0] ?? "");
    const server = (await (
      await route(`${issuer.href}/.well-known/oauth-authorization-server`)
    ).json()) as { issuer: string; registration_endpoint: string; authorization_endpoint: string };
    expect(server.issuer).toBe(resource.authorization_servers[0]);
    expect(server.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
    // RFC 8414 path insertion, which MCP clients try first.
    const inserted = await route(`${AUTH}/.well-known/oauth-authorization-server/v1/auth`);
    expect(inserted.status).toBe(200);
  });

  it("hands out tokens only through the OAuth token endpoint", async () => {
    const { cookie } = await signedInUser();
    expect((await route(`${ISSUER}/token`, { headers: { cookie } })).status).toBe(404);
  });

  it("refuses a token that is not one of ours", async () => {
    const res = await mcpPost("not-a-jwt");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});

describe("a granted token", () => {
  it("initializes and lists no tools over stateless Streamable HTTP", async () => {
    const { token } = await grantedUser();
    const client = await connect(token);
    expect((await client.listTools()).tools).toEqual([]);
    expect(client.getServerVersion()?.name).toBe("wise-biz-store");
    await client.close();
  });

  it("keeps its business across a refresh", async () => {
    const { tenantId, clientId } = await grantedUser();
    const res = await route(`${ISSUER}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshTokens.get(clientId) ?? "",
        client_id: clientId,
        resource: MCP,
      }),
    });
    const { access_token } = (await res.json()) as { access_token: string };
    const claims = JSON.parse(
      Buffer.from(access_token.split(".")[1] ?? "", "base64url").toString(),
    ) as Record<string, unknown>;
    expect(claims.tenant_id).toBe(tenantId);
    expect((await mcpPost(access_token)).status).toBe(200);
  });

  it("is refused without a tenant_id claim, however well signed", async () => {
    const { user, tenantId, clientId } = await grantedUser();
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const keys = [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "EdDSA" }];
    const jwksUrl = "http://localhost:3102/jwks";
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const token = (extra: object) => {
      const exp = Math.floor(Date.now() / 1000) + 60;
      const claims = { iss: ISSUER, aud: MCP, sub: user.userId, azp: clientId, exp, ...extra };
      const body = `${b64({ alg: "EdDSA", kid: "k1" })}.${b64(claims)}`;
      return `${body}.${sign(null, Buffer.from(body), privateKey).toString("base64url")}`;
    };
    const server = createStoreMcp({ ...deps, resource: MCP, jwksUrl });
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
      new Request(input, init).url === jwksUrl
        ? Promise.resolve(Response.json({ keys }))
        : route(input, init),
    );
    const post = (bearer: string) =>
      server(
        new Request(MCP, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
    try {
      expect((await post(token({ tenant_id: tenantId }))).status).toBe(200);
      expect((await post(token({}))).status).toBe(401);
    } finally {
      vi.stubGlobal("fetch", route);
    }
  });

  it("may read the keys over an internal address while the issuer stays public", async () => {
    const { token } = await grantedUser();
    const internal = "http://api.internal:3001";
    const fetched: string[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      fetched.push(req.url);
      return route(req.url.replace(internal, AUTH), init);
    });
    const post = (server: typeof app) =>
      server(
        new Request(MCP, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
    const endpoints = authEndpoints(`${AUTH}/`, internal);
    expect(endpoints).toEqual({ issuer: ISSUER, jwksUrl: `${internal}/v1/auth/jwks` });
    try {
      expect((await post(createStoreMcp({ ...deps, ...endpoints, resource: MCP }))).status).toBe(
        200,
      );
      expect(fetched).toContain(`${internal}/v1/auth/jwks`);
      // The token's issuer is the public URL: a server that expected the internal one would refuse it.
      const wrong = { ...endpoints, issuer: `${internal}/v1/auth` };
      expect((await post(createStoreMcp({ ...deps, ...wrong, resource: MCP }))).status).toBe(401);
    } finally {
      vi.stubGlobal("fetch", route);
    }
  });

  it("is refused by a server with another audience", async () => {
    const { token } = await grantedUser();
    expect((await mcpPost(token, OTHER_MCP)).status).toBe(401);
  });

  it("stops working when the consent is deleted", async () => {
    const { user, token } = await grantedUser();
    await admin.query("delete from identity.oauth_consents where user_id = $1", [user.userId]);
    expect((await mcpPost(token)).status).toBe(401);
  });

  it("stops working when the membership is deactivated", async () => {
    const { user, tenantId, token } = await grantedUser();
    await admin.query(
      "update tenancy.memberships set status = 'suspended' where tenant_id = $1 and user_id = $2",
      [tenantId, user.userId],
    );
    expect((await mcpPost(token)).status).toBe(401);
  });

  it("stops working when the client is disabled", async () => {
    const { clientId, token } = await grantedUser();
    await admin.query("update identity.oauth_clients set disabled = true where client_id = $1", [
      clientId,
    ]);
    expect((await mcpPost(token)).status).toBe(401);
  });

  it("fails closed with a 5xx when the grant cannot be read", async () => {
    const { token } = await grantedUser();
    await admin.query("revoke select on identity.oauth_consents from wb_identity");
    try {
      expect((await mcpPost(token)).status).toBe(503);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toHaveProperty("tenant_id");
      expect(JSON.stringify(logged)).not.toContain(token);
    } finally {
      await admin.query("grant select on identity.oauth_consents to wb_identity");
    }
  });
});

describe("choosing the business", () => {
  it("sends a user with no active business to the picker, never to consent", async () => {
    const user = await signedInUser();
    const next = await authorize(user, await register(), "v".repeat(43), MCP);
    expect(next.pathname).toBe("/pick");
  });
});
