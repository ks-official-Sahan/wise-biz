import { getConnInfo } from "@hono/node-server/conninfo";
import { OpenAPIHono } from "@hono/zod-openapi";
import { uuidv7 } from "@wise-biz/ids";
import { createEntitlementStore } from "@wise-biz/module-billing";
import { deviceAuth } from "@wise-biz/module-devices";
import {
  AUTH_BASE_PATH,
  CLIENT_IP_HEADER,
  PLATFORM_AUTH_BASE_PATH,
} from "@wise-biz/module-identity";
import { permits, setPolicy } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";

import { isDevLike } from "./env-mode.ts";
import { createErrorHandler, notFoundHandler, validationHook } from "./errors.ts";
import { mountHealth } from "./health.ts";
import {
  LIMITS,
  bodyEmail,
  clientIp,
  createPolicyMatrixCache,
  emailDigest,
  ipBucket,
  originGuard,
  rateLimit,
  sha256Hex,
} from "./kernel/auth/index.ts";
import { deviceNonces } from "./kernel/device/nonces.ts";
import { mountPlatform } from "./kernel/platform.ts";
import { createLogger } from "./logger.ts";
import { mountMcpGrants } from "./mcp-grants.ts";
import { bodyLimit } from "./middleware/body-limit.ts";
import { corsAllowlist } from "./middleware/cors.ts";
import { requestLogger } from "./middleware/logger.ts";
import { requestId } from "./middleware/request-id.ts";
import { securityHeaders } from "./middleware/security.ts";
import { suspendedGuard } from "./middleware/suspended.ts";
import { tenantResolver } from "./middleware/tenant.ts";
import { tracing } from "./middleware/tracing.ts";
import { mountStoreMcpLookup } from "./store-mcp-lookup.ts";

import type { RedisLike } from "./health.ts";
import type { AuthResolver, KernelRedis, PolicyRowsLoader } from "./kernel/auth/index.ts";
import type { StoreMcpLookupOptions } from "./store-mcp-lookup.ts";
import type {
  AppEnv,
  AuthContext,
  IdempotencyCache,
  ModuleDeps,
  WbModule,
} from "@wise-biz/module-kit";
import type { Context, MiddlewareHandler } from "hono";
import type pg from "pg";
import type { Logger } from "pino";

export interface ApiEnv {
  readonly NODE_ENV: "development" | "test" | "production";
  readonly CORS_ORIGINS: readonly string[];
  readonly LOG_LEVEL?: string;
  /** Trusted reverse-proxy hops (client IP for rate limits and sessions.ip_address). 0 = socket peer only. */
  readonly TRUST_PROXY_HOPS?: number;
}

/** The slice of the identity port the app mounts at /v1/auth/*. */
export interface AuthHandler {
  handler(req: Request): Promise<Response>;
  /** The platform-staff authorization server; absent: nothing is mounted at /v1/platform-auth. */
  platformHandler?: (req: Request) => Promise<Response>;
}

export interface CreateAppOptions {
  modules: readonly WbModule[];
  pool: pg.Pool;
  /** Optional read replica pool, handed to modules as `deps.readPool`. */
  readPool?: pg.Pool;
  redis: RedisLike;
  env: ApiEnv;
  /** Resolves the caller. Production: `sessionResolver`; tests inject a header-based resolver. Required. */
  auth: AuthResolver;
  /** Tenancy policy rows for the per-request matrix (cached by tenant + permissions version). Default: no rows. */
  policyRows?: PolicyRowsLoader;
  /** Redis for the policy cache (read-through) and the sign-in/sign-up/create-business rate limiter (fail closed). */
  kernelRedis?: KernelRedis;
  /** Identity (Better Auth) handler, mounted at /v1/auth/*. Omit to leave /v1/auth unmounted. */
  identity?: AuthHandler;
  logger?: Logger;
  /** Redis-backed (or any) cache of completed idempotent responses; omit to rely on Postgres alone. */
  idempotencyCache?: IdempotencyCache;
  idempotencyTtlMs?: number;
  clock?: { now(): number };
  /** The Store MCP's internal customer lookup. Omit while MCP is off. */
  storeMcp?: StoreMcpLookupOptions;
  /** Max request body in bytes (default 1 MiB). */
  bodyLimitBytes?: number;
}

const ANON: AuthContext = Object.freeze({ kind: "anonymous" });

/** Socket peer address when running under @hono/node-server; undefined in tests (app.request). */
function socketIp(c: Context<AppEnv>): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

/** Modules that may run in this environment (devOnly ones are skipped in production). */
export function mountableModules(
  modules: readonly WbModule[],
  nodeEnv: ApiEnv["NODE_ENV"],
): WbModule[] {
  return modules.filter((m) => !(m.devOnly === true && !isDevLike(nodeEnv)));
}

const OAUTH_DISCOVERY_PATH = `/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`;
const PLATFORM_DISCOVERY_PATH = `/.well-known/oauth-authorization-server${PLATFORM_AUTH_BASE_PATH}`;

export function createApp(opts: CreateAppOptions): OpenAPIHono<AppEnv> {
  const { pool, redis, env } = opts;
  const clock = opts.clock ?? { now: Date.now };
  const logger = opts.logger ?? createLogger(env.LOG_LEVEL);
  const modules = mountableModules(opts.modules, env.NODE_ENV);

  // Owner gets every registered module permission; other roles come from stored tenancy grants (per tenant).
  const catalog = createCatalog(...modules.map((m) => m.permissions));
  const noGrants = matrixFromRows(catalog, []);
  const policy = createPolicyMatrixCache({
    catalog,
    loadRows: opts.policyRows ?? (() => Promise.resolve([])),
    redis: opts.kernelRedis,
    logger,
  });
  const hops = env.TRUST_PROXY_HOPS ?? 0;
  const trustedIp = (c: Context<AppEnv>): string => clientIp(c, hops, socketIp(c));
  const ipOf = (c: Context<AppEnv>): string => ipBucket(trustedIp(c));

  const app = new OpenAPIHono<AppEnv>({ defaultHook: validationHook });

  // Order is part of the contract (docs/prompts/P0/06-api-db-rls.md).
  app.use("*", requestId());
  app.use("*", requestLogger(logger, clock));
  app.use("*", tracing());
  app.use("*", securityHeaders());
  app.use("*", corsAllowlist(env.CORS_ORIGINS));
  app.use("*", bodyLimit(opts.bodyLimitBytes));
  app.use("*", originGuard(env.CORS_ORIGINS));
  const entitlements = createEntitlementStore({ pool, clock });
  const resolveAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
    // Better Auth's own surfaces read the session themselves, so skip our resolver (saves 2 queries).
    const authSurface =
      c.req.path.startsWith("/v1/auth/") ||
      c.req.path.startsWith(`${PLATFORM_AUTH_BASE_PATH}/`) ||
      c.req.path === OAUTH_DISCOVERY_PATH ||
      c.req.path === PLATFORM_DISCOVERY_PATH;
    c.set("auth", authSurface ? ANON : await opts.auth(c));
    await next();
  };
  const policyContext: MiddlewareHandler<AppEnv> = async (c, next) => {
    const auth = c.get("auth");
    const matrix =
      auth.kind === "user" && auth.tenantId !== null
        ? await policy.matrixFor(auth.tenantId, auth.permissionsVersion, c.get("requestId"))
        : noGrants;
    setPolicy(c, { matrix, now: () => clock.now() });
    await next();
  };
  app.use("*", resolveAuth);
  app.use("*", tenantResolver());
  app.use("*", policyContext);
  // Signed terminal requests (RFC 9421): verified against the enrolled device on every request, nonces in Redis.
  app.use("*", deviceAuth({ pool, nonces: deviceNonces(opts.kernelRedis), clock }));

  // One store (it owns the cache): shared by the suspension guard and the module deps.
  app.use("*", suspendedGuard(entitlements));

  // Rate limits: Redis, FAIL CLOSED (503) and ONLY on these writes; reads never touch the limiter.
  const limited = { redis: opts.kernelRedis, method: "POST" } as const;
  app.use(
    "/v1/devices/enroll",
    rateLimit([{ name: "enroll:ip", ...LIMITS.enrollPerIp, subject: ipOf }], limited),
  );
  // Terminals are limited per device (the signature is verified above), so one busy or hostile terminal cannot spend
  // the business's CPU. A request with no verified device has no subject and is not counted here.
  const deviceSubject = (c: Context<AppEnv>): string | null => c.get("device")?.deviceId ?? null;
  app.use(
    "/v1/devices/pin-login",
    rateLimit(
      [{ name: "pin-login:device", ...LIMITS.pinLoginPerDevice, subject: deviceSubject }],
      limited,
    ),
  );
  app.use(
    "/v1/sync/commands",
    rateLimit(
      [{ name: "sync-push:device", ...LIMITS.syncPushPerDevice, subject: deviceSubject }],
      limited,
    ),
  );
  app.use(
    "/v1/payments/terminal/*",
    rateLimit(
      [
        {
          name: "payments-terminal:device",
          ...LIMITS.paymentsTerminalPerDevice,
          subject: deviceSubject,
        },
      ],
      limited,
    ),
  );
  // Public pay links: anyone with a link can press Pay, so bound the gateway calls one address can cause.
  app.use(
    "/p/*",
    rateLimit([{ name: "pay-link:ip", ...LIMITS.payLinkPerIp, subject: ipOf }], limited),
  );
  app.use(
    "/v1/customers/lookup",
    rateLimit(
      [
        {
          name: "customer-lookup:device",
          ...LIMITS.customerLookupPerDevice,
          subject: deviceSubject,
        },
      ],
      limited,
    ),
  );
  app.use(
    "/v1/devices/pin",
    rateLimit(
      [
        {
          name: "set-pin:user",
          ...LIMITS.setPinPerUser,
          subject: (c) => {
            const auth = c.get("auth");
            return auth.kind === "user" ? auth.userId : null;
          },
        },
      ],
      { redis: opts.kernelRedis, method: "PUT" },
    ),
  );
  app.use(
    "/v1/devices/heartbeat",
    rateLimit(
      [{ name: "heartbeat:device", ...LIMITS.heartbeatPerDevice, subject: deviceSubject }],
      limited,
    ),
  );
  app.use(
    "/v1/auth/sign-in/*",
    rateLimit(
      [
        { name: "signin:ip", ...LIMITS.signInPerIp, subject: ipOf },
        {
          // One source cannot lock an account out for everyone: the tight bucket is per address AND email...
          name: "signin:ip-email",
          ...LIMITS.signInPerIpEmail,
          subject: async (c) => {
            const email = await bodyEmail(c);
            return email === null ? null : `${ipOf(c)}:${emailDigest(email)}`;
          },
        },
        {
          // ...and a looser per-email bucket still stops guessing spread over many addresses.
          name: "signin:email",
          ...LIMITS.signInPerEmail,
          subject: async (c) => {
            const email = await bodyEmail(c);
            return email === null ? null : emailDigest(email);
          },
        },
      ],
      limited,
    ),
  );
  app.use(
    "/v1/auth/sign-up/*",
    rateLimit(
      [
        { name: "signup:ip", ...LIMITS.signUpPerIp, subject: ipOf },
        {
          name: "signup:email",
          ...LIMITS.signUpPerEmail,
          subject: async (c) => {
            const email = await bodyEmail(c);
            return email === null ? null : emailDigest(email);
          },
        },
      ],
      limited,
    ),
  );
  // Every OTHER unsafe auth route (change-password, update-user, revoke-*, sign-out...): per session, per IP without one.
  app.use(
    "/v1/auth/*",
    rateLimit(
      [
        {
          name: "auth-write",
          ...LIMITS.authWritePerSession,
          subject: (c) => {
            if (
              c.req.path.startsWith("/v1/auth/sign-in/") ||
              c.req.path.startsWith("/v1/auth/sign-up/")
            ) {
              return null;
            } // covered above
            const cookie = c.req.header("cookie");
            return cookie === undefined || cookie === ""
              ? `ip:${ipOf(c)}`
              : `session:${sha256Hex(cookie)}`;
          },
        },
        {
          // The cookie is client-chosen, so the session bucket alone can be dodged (for example to mail
          // send-verification-email to any address). Every unsafe auth route also counts per IP.
          name: "auth-write-ip",
          ...LIMITS.authWritePerIp,
          subject: (c) =>
            c.req.path.startsWith("/v1/auth/sign-in/") || c.req.path.startsWith("/v1/auth/sign-up/")
              ? null
              : ipOf(c),
        },
      ],
      { redis: opts.kernelRedis, unsafeOnly: true },
    ),
  );
  app.use(
    "/v1/tenancy/tenants",
    rateLimit(
      [
        {
          name: "create-business:user",
          ...LIMITS.createBusinessPerUser,
          subject: (c) => {
            const auth = c.get("auth");
            return auth.kind === "user" ? auth.userId : null;
          },
        },
      ],
      limited,
    ),
  );
  // Public storefront writes (P2-07c): sign-in codes per email, orders per shopper session, IP as a loose backstop.
  const shopperIp = { name: "shopper:ip", ...LIMITS.shopperPerIp, subject: ipOf };
  const shopperEmail = async (c: Context<AppEnv>): Promise<string | null> => {
    const email = await bodyEmail(c);
    return email === null ? null : emailDigest(email);
  };
  app.use(
    "/v1/storefront/public/otp",
    rateLimit(
      [
        shopperIp,
        { name: "shopper-code:email", ...LIMITS.shopperCodePerEmail, subject: shopperEmail },
      ],
      limited,
    ),
  );
  app.use(
    "/v1/storefront/public/otp/verify",
    rateLimit(
      [
        shopperIp,
        { name: "shopper-verify:email", ...LIMITS.shopperVerifyPerEmail, subject: shopperEmail },
      ],
      limited,
    ),
  );
  // Digest, not the token: bucket keys must not hold a bearer secret.
  const shopperSession = (c: Context<AppEnv>): string | null => {
    const token = c.req.header("x-shopper-token");
    return token === undefined || token === "" ? null : sha256Hex(token);
  };
  app.use(
    "/v1/storefront/public/orders",
    rateLimit(
      [
        shopperIp,
        {
          name: "shopper-order:session",
          ...LIMITS.shopperOrderPerSession,
          subject: shopperSession,
        },
      ],
      limited,
    ),
  );
  // Pay online (P2-08b): each click may open a gateway page, so it gets its own per-session bucket.
  app.use(
    "/v1/storefront/public/orders/:id/pay",
    rateLimit(
      [
        shopperIp,
        { name: "shopper-pay:session", ...LIMITS.shopperOrderPerSession, subject: shopperSession },
      ],
      limited,
    ),
  );
  // Sending invites (exact path, so accept and revoke are not counted here): per admin and per business. Only callers
  // who may invite are counted, so members without the permission (404 at the route) cannot use up the business bucket.
  app.use(
    "/v1/tenancy/invites",
    rateLimit(
      [
        {
          name: "invite:user",
          ...LIMITS.invitePerUser,
          subject: (c) => {
            const auth = c.get("auth");
            return auth.kind === "user" && permits(c, "tenancy:manage") ? auth.userId : null;
          },
        },
        {
          name: "invite:tenant",
          ...LIMITS.invitePerTenant,
          subject: (c) => {
            const auth = c.get("auth");
            return auth.kind === "user" && permits(c, "tenancy:manage") ? auth.tenantId : null;
          },
        },
      ],
      limited,
    ),
  );
  // Invite acceptance: per signed-in user (guessing tokens needs a session first), fail closed like the others.
  app.use(
    "/v1/tenancy/invites/accept",
    rateLimit(
      [
        {
          name: "accept-invite:user",
          ...LIMITS.acceptInvitePerUser,
          subject: (c) => {
            const auth = c.get("auth");
            return auth.kind === "user" ? auth.userId : null;
          },
        },
      ],
      limited,
    ),
  );
  // Open dynamic client registration (ADR 0049): anyone may call it, so each address gets a small quota of its own.
  app.use(
    "/v1/auth/oauth2/register",
    rateLimit(
      [{ name: "oauth-register:ip", limit: 5, windowMs: 10 * 60_000, subject: ipOf }],
      limited,
    ),
  );
  if (opts.identity) {
    const identity = opts.identity;
    // Better Auth reads the client IP ONLY from CLIENT_IP_HEADER: strip anything the client sent, set the trusted one.
    const withClientIp = (c: Context<AppEnv>): Request => {
      const headers = new Headers(c.req.raw.headers);
      headers.delete(CLIENT_IP_HEADER);
      const ip = trustedIp(c);
      if (ip !== "unknown") headers.set(CLIENT_IP_HEADER, ip);
      return new Request(c.req.raw, { headers });
    };
    app.all("/v1/auth/*", (c) => identity.handler(withClientIp(c)));
    const platform = identity.platformHandler;
    if (platform) {
      app.use(
        `${PLATFORM_AUTH_BASE_PATH}/*`,
        rateLimit([{ name: "platform-auth:ip", ...LIMITS.authWritePerIp, subject: ipOf }], {
          redis: opts.kernelRedis,
          unsafeOnly: true,
        }),
      );
      // The one GET that starts a sign-in. Keys and discovery stay unlimited: the resource server reads them.
      app.use(
        `${PLATFORM_AUTH_BASE_PATH}/oauth2/authorize`,
        rateLimit([{ name: "platform-authorize:ip", limit: 20, windowMs: 60_000, subject: ipOf }], {
          redis: opts.kernelRedis,
          method: "GET",
        }),
      );
      app.all(`${PLATFORM_AUTH_BASE_PATH}/*`, (c) => platform(withClientIp(c)));
      app.get(PLATFORM_DISCOVERY_PATH, (c) => platform(c.req.raw));
    }
    // RFC 8414 puts the issuer's path after the well-known segment, outside /v1/auth. 404 while MCP is off.
    app.get(OAUTH_DISCOVERY_PATH, (c) => identity.handler(c.req.raw));
  }

  mountHealth(app, { pool, redis });
  const deps: ModuleDeps = {
    pool,
    entitlements,
    ...(opts.readPool && { readPool: opts.readPool }),
    clock,
    ids: { uuidv7 },
    catalog,
    ...(opts.idempotencyCache && { idempotencyCache: opts.idempotencyCache }),
    ...(opts.idempotencyTtlMs !== undefined && { idempotencyTtlMs: opts.idempotencyTtlMs }),
  };
  mountPlatform(app);
  if (opts.storeMcp) {
    mountStoreMcpLookup(app, { ...opts.storeMcp, catalog, entitlements, now: () => clock.now() });
  }
  mountMcpGrants(app, deps);
  for (const m of modules) m.routes(app, deps);

  if (isDevLike(env.NODE_ENV)) {
    app.doc31("/openapi.json", openapiInfo);
  }

  app.onError(createErrorHandler(logger));
  app.notFound(notFoundHandler);
  return app;
}

export const openapiInfo = {
  openapi: "3.1.0",
  info: { title: "wise-biz API", version: "1.0.0" },
} as const;
