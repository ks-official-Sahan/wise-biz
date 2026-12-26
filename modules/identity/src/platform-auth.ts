import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt } from "better-auth/plugins";

import { hasRecentPasskey, PLATFORM_CONSENT_REFERENCE } from "./platform-grants.ts";

import type { BetterAuthOptions } from "better-auth";
import type { drizzleAdapter } from "better-auth/adapters/drizzle";
import type pg from "pg";

/** The platform issuer's own base path, so its tokens never share an issuer with the Store MCP's. */
export const PLATFORM_AUTH_BASE_PATH = "/v1/platform-auth";

export interface PlatformAuthOptions {
  /** Public URL of the platform MCP server; the audience of every access token. HTTPS except on loopback. */
  resource: string;
  /** Console page that signs the user in with a passkey (also where a signed-out request goes). */
  passkeyPage: string;
  consentPage: string;
  /** The one pre-registered public PKCE client. */
  clientId: string;
  redirectUris: string[];
}

const ACCESS_TOKEN_SECONDS = 10 * 60;
const REFRESH_TOKEN_SECONDS = 60 * 60;
const SCOPES = ["offline_access"];

/** Everything else under the base path, including every sign-in route of the library, answers 404. */
const ROUTES: ReadonlySet<string> = new Set([
  `GET ${PLATFORM_AUTH_BASE_PATH}/oauth2/authorize`,
  `POST ${PLATFORM_AUTH_BASE_PATH}/oauth2/consent`,
  `POST ${PLATFORM_AUTH_BASE_PATH}/oauth2/continue`,
  `POST ${PLATFORM_AUTH_BASE_PATH}/oauth2/token`,
  `GET ${PLATFORM_AUTH_BASE_PATH}/jwks`,
  `GET /.well-known/oauth-authorization-server${PLATFORM_AUTH_BASE_PATH}`,
]);

export const AUTHORIZATION_PATHS: ReadonlySet<string> = new Set([
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/continue",
]);

/**
 * The store issuer's view of the database (docs/adr/0055): the platform client and resource are not in it, so no grant
 * there can resolve them, however the request names them.
 */
export function withoutPlatform(
  adapter: ReturnType<typeof drizzleAdapter>,
  o: Pick<PlatformAuthOptions, "clientId" | "resource">,
): ReturnType<typeof drizzleAdapter> {
  return (options) => {
    const base = adapter(options);
    return {
      ...base,
      findOne: async <T>(query: Parameters<typeof base.findOne>[0]) => {
        const row = await base.findOne<T>(query);
        const found = row as { clientId?: unknown; identifier?: unknown } | null;
        if (query.model === "oauthClient" && found?.clientId === o.clientId) return null;
        if (query.model === "oauthResource" && found?.identifier === o.resource) return null;
        return row;
      },
    };
  };
}

/** Whether an authorization call names the platform client or resource anywhere, repeated parameters included. */
export function namesPlatform(
  o: Pick<PlatformAuthOptions, "clientId" | "resource">,
  query: unknown,
  body: unknown,
): boolean {
  const signed = (body as { oauth_query?: unknown } | undefined)?.oauth_query;
  const signedParams = new URLSearchParams(typeof signed === "string" ? signed : "");
  const values = (name: string): unknown[] => [
    ...signedParams.getAll(name),
    ...[query, body].flatMap((source) =>
      [(source as Record<string, unknown> | undefined)?.[name]].flat(),
    ),
  ];
  return values("client_id").includes(o.clientId) || values("resource").includes(o.resource);
}

/** The authorization request behind this call: the query itself, or the signed query a console page posts back. */
function authorizationParams(path: string, query: unknown, body: unknown): Record<string, unknown> {
  if (path === "/oauth2/authorize") return (query ?? {}) as Record<string, unknown>;
  const signed = (body as { oauth_query?: unknown } | undefined)?.oauth_query;
  return Object.fromEntries(new URLSearchParams(typeof signed === "string" ? signed : ""));
}

/** Writes the client and its link to the platform resource. Idempotent. */
async function provisionClient(pool: pg.Pool, o: PlatformAuthOptions): Promise<void> {
  await pool.query(
    `insert into identity.oauth_resources (identifier, name, created_at, updated_at)
     values ($1, $1, now(), now()) on conflict (identifier) do nothing`,
    [o.resource],
  );
  await pool.query(
    `insert into identity.oauth_clients (client_id, name, redirect_uris, token_endpoint_auth_method, application_type,
       grant_types, response_types, scopes, require_pkce, created_at, updated_at)
     values ($1, 'wise-biz platform MCP', $2, 'none', 'native', '{authorization_code,refresh_token}', '{code}', $3, true,
       now(), now())
     on conflict (client_id) do update set redirect_uris = excluded.redirect_uris, updated_at = now()`,
    [o.clientId, o.redirectUris, SCOPES],
  );
  await pool.query(
    `insert into identity.oauth_client_resources (client_id, resource_id, created_at)
     values ($1, $2, now()) on conflict (client_id, resource_id) do nothing`,
    [o.clientId, o.resource],
  );
}

/**
 * The second authorization server, for platform staff (docs/adr/0055). `shared` carries the session, cookie and storage
 * settings of the main instance, so both read the same sign-in.
 */
export function createPlatformAuth(
  shared: Omit<BetterAuthOptions, "basePath" | "plugins" | "hooks">,
  pool: pg.Pool,
  o: PlatformAuthOptions & { isPlatformAdmin(userId: string): Promise<boolean> },
): (req: Request) => Promise<Response> {
  const notFound = () => new APIError("NOT_FOUND");
  const auth = betterAuth({
    ...shared,
    basePath: PLATFORM_AUTH_BASE_PATH,
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: o.resource,
        loginPage: o.passkeyPage,
        consentPage: o.consentPage,
        scopes: SCOPES,
        allowDynamicClientRegistration: false,
        accessTokenExpiresIn: ACCESS_TOKEN_SECONDS,
        refreshTokenExpiresIn: REFRESH_TOKEN_SECONDS,
        refreshTokenReuseInterval: 0,
        postLogin: {
          page: o.passkeyPage,
          shouldRedirect: async ({ session, user }) =>
            !(await hasRecentPasskey(pool, session.id, user.id)),
          consentReferenceId: () => PLATFORM_CONSENT_REFERENCE,
        },
        // Runs for every JWT access token, at code exchange and at every refresh. An opaque token would skip it, but
        // none can be issued here: without `resource` both grants fall back to the one authorize pinned.
        extensions: [
          {
            claims: {
              accessToken: async ({ client, user, sessionId, referenceId, resources }) => {
                const allowed =
                  client.clientId === o.clientId &&
                  referenceId === PLATFORM_CONSENT_REFERENCE &&
                  resources?.length === 1 &&
                  resources[0] === o.resource &&
                  user != null &&
                  sessionId !== undefined &&
                  (await hasRecentPasskey(pool, sessionId, user.id)) &&
                  (await o.isPlatformAdmin(user.id));
                if (!allowed) throw new APIError("BAD_REQUEST", { error: "invalid_grant" });
                return {};
              },
            },
          },
        ],
      }),
    ],
    hooks: {
      // Also runs when consent and continue re-enter the authorize endpoint.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/oauth2/token") {
          const clientId = (ctx.body as { client_id?: unknown } | undefined)?.client_id;
          if (clientId !== o.clientId || ctx.headers?.has("authorization")) throw notFound();
          return;
        }
        if (!AUTHORIZATION_PATHS.has(ctx.path)) return;
        const params = authorizationParams(ctx.path, ctx.query, ctx.body);
        if (params.client_id !== o.clientId || params.resource !== o.resource) throw notFound();
        const session = await getSessionFromCtx(ctx);
        // Signed out: only authorize goes on, to the passkey page.
        if (session === null && ctx.path !== "/oauth2/authorize") throw notFound();
        if (session !== null && !(await o.isPlatformAdmin(session.user.id))) throw notFound();
        if (ctx.path === "/oauth2/authorize") {
          // Every authorization asks again, whatever consent is on file and whatever `prompt` the client sent. Only the
          // client's own GET: consent and continue re-enter here, and forcing it then would ask forever.
          if (ctx.request?.method !== "GET") return;
          return { context: { query: { ...ctx.query, prompt: "consent" } } };
        }
        // Consent and continue require a recent passkey too; authorize redirects to the passkey page instead.
        if (session && !(await hasRecentPasskey(pool, session.session.id, session.user.id))) {
          throw notFound();
        }
      }),
    },
  });

  // Once per process; a failure (database not ready) is retried by the next request.
  let provisioned: Promise<void> | undefined;
  return async (req) => {
    if (!ROUTES.has(`${req.method} ${new URL(req.url).pathname}`)) {
      return new Response("Not Found", { status: 404 });
    }
    provisioned ??= provisionClient(pool, o).catch((err: unknown) => {
      provisioned = undefined;
      throw err;
    });
    await provisioned;
    return auth.handler(req);
  };
}
