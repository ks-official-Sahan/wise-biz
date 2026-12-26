import { serve } from "@hono/node-server";
import { checkPoolRole, createPool, instrumentPool } from "@wise-biz/db";
import {
  assertProductionEnv,
  authEnv,
  consoleEnv,
  customerEnv,
  databaseEnv,
  defineEnv,
  entitlementEnv,
  httpEnv,
  identityDbEnv,
  inviteEnv,
  pinEnv,
  realtimeEnv,
  mailEnv,
  observabilityEnv,
  paymentsEnv,
  platformDbEnv,
  redisEnv,
  storageEnv,
  storefrontEnv,
  shopperEnv,
  webauthnEnv,
  storeMcpEnv,
  platformMcpEnv,
} from "@wise-biz/env";
import { uuidv7 } from "@wise-biz/ids";
import { createMailer, mailerLogHooks } from "@wise-biz/mailer";
import { createCustomerContactLookup, envKeyWrapper } from "@wise-biz/module-customers";
import {
  SESSION_COOKIE_NAME,
  createIdentity,
  AUTH_BASE_PATH,
  createOAuthGrants,
  hasRecentPasskey,
} from "@wise-biz/module-identity";
import { createTenancyPorts } from "@wise-biz/module-tenancy";
import { captureQuotaBlocked } from "@wise-biz/observability";
import {
  createSimulator,
  simulatorHandler,
  simulatorHostedPage,
} from "@wise-biz/payments-adapters/simulator";
import { nodeRedisCap } from "@wise-biz/rate-limit";
import { guardFromEnv, storeFromEnv } from "@wise-biz/storage";
import { createClient } from "redis";

import { tenantAnalytics, upstashPipelineAdapter } from "./analytics-redis.ts";
import { createApp } from "./app.ts";
import { entitlementTokens } from "./entitlement-tokens.ts";
import { redisIdempotencyCache } from "./idempotency-cache.ts";
import { nodeRedisKernel, sessionResolver } from "./kernel/auth/index.ts";
import { deviceNonces } from "./kernel/device/nonces.ts";
import { createLogger } from "./logger.ts";
import { revokeAllMcpGrants } from "./mcp-grants.ts";
import { createModules, tenantCountry } from "./modules.ts";
import { createSyncMetrics } from "./sync-metrics.ts";

import type { CacheOnMetric } from "./idempotency-cache.ts";
import type { EnvSource } from "@wise-biz/env";
import type { AddressInfo } from "node:net";

const CLOSE_GRACE_MS = 5000;
export const PLATFORM_MCP_CLIENT_ID = "wise-biz-platform-mcp";

export const API_ENV = {
  ...databaseEnv,
  ...identityDbEnv,
  ...platformDbEnv,
  ...authEnv,
  ...redisEnv,
  ...observabilityEnv,
  ...httpEnv,
  ...mailEnv,
  ...inviteEnv,
  ...pinEnv,
  ...realtimeEnv,
  ...storageEnv,
  ...consoleEnv,
  ...customerEnv,
  ...webauthnEnv,
  ...storefrontEnv,
  ...shopperEnv,
  ...paymentsEnv,
  ...entitlementEnv,
  // Public URL of apps/mcp-store (the same value it runs with). Set: the API is its OAuth server (ADR 0049).
  STORE_MCP_URL: storeMcpEnv.STORE_MCP_URL,
  // Public URL of the platform MCP server. Set: the API is its OAuth server for platform staff (ADR 0055).
  ...platformMcpEnv,
};

export interface RunningServer {
  port: number;
  /** Stop accepting connections, drain, close pool and redis. */
  close(): Promise<void>;
}

/** Validate env, build dependencies, listen. `source` is a parameter so tests never touch process.env. */
export async function startServer(
  source: EnvSource = process.env,
  hooks: { onMetric?: CacheOnMetric } = {},
): Promise<RunningServer> {
  assertProductionEnv(source);
  const env = defineEnv(API_ENV, source);
  const logger = createLogger(env.LOG_LEVEL);
  // Transactional mail (verification, second factor, invites). Sends never block a request: see the callers.
  const mailer = createMailer(env, mailerLogHooks(logger));
  // CORS allowlist without wildcards: the same origins are WebAuthn origins and Better Auth trusted origins.
  const origins = env.CORS_ORIGINS.filter((o) => o !== "*");

  const pool = createPool(env.DATABASE_URL, {
    max: env.DATABASE_POOL_MAX,
    applicationName: "wb-api",
    onError: (err) => {
      logger.warn({ err }, "idle postgres client error");
    },
  });
  if (env.NODE_ENV !== "production") instrumentPool(pool);
  // Optional read replica (Neon read-only endpoint): heavy, lag-tolerant reads only. Absent: everything uses the primary.
  const readPool =
    env.DATABASE_READ_URL === undefined
      ? undefined
      : createPool(env.DATABASE_READ_URL, {
          max: env.DATABASE_POOL_MAX,
          applicationName: "wb-api-read",
          onError: (err) => {
            logger.warn({ err }, "idle replica client error");
          },
        });
  // Dedicated pool for the identity schema: wb_identity is the only role allowed to touch it (ADR 0010).
  const identityPool = createPool(env.DATABASE_IDENTITY_URL, {
    max: Math.min(env.DATABASE_POOL_MAX, 10),
    applicationName: "wb-api-identity",
    onError: (err) => {
      logger.warn({ err }, "idle identity postgres client error");
    },
  });
  // Platform-staff transactions only (ADR 0051). Small: the role's connection limit (20) is shared by all replicas.
  const platformPool = createPool(env.DATABASE_PLATFORM_URL, {
    max: Math.min(env.DATABASE_POOL_MAX, 3),
    applicationName: "wb-api-platform",
    requireRole: "wb_platform",
    onError: (err) => {
      logger.warn({ err }, "idle platform postgres client error");
    },
  });
  if (env.NODE_ENV !== "production") instrumentPool(platformPool);
  // Fail fast instead of retrying forever silently: readiness reports Redis, the API still serves.
  const REDIS_BOOT_WAIT_MS = 500;
  const redis = createClient({
    url: env.REDIS_URL,
    socket: { connectTimeout: 2000, reconnectStrategy: (retries) => Math.min(retries * 200, 5000) },
    disableOfflineQueue: true,
  });
  redis.on("error", (err: unknown) => {
    logger.error({ err }, "redis error");
  });

  const analyticsRedis = upstashPipelineAdapter(redis);
  const syncMetrics = createSyncMetrics(logger);
  syncMetrics.start();

  const teardown = async (): Promise<void> => {
    syncMetrics.stop();
    try {
      await pool.end();
    } catch {
      // already ended or never connected
    }
    try {
      await readPool?.end();
    } catch {
      // already ended or never connected
    }
    try {
      await identityPool.end();
    } catch {
      // already ended or never connected
    }
    try {
      await platformPool.end();
    } catch {
      // already ended or never connected
    }
    // close() waits for the socket; with Redis lost mid-run the client is reconnecting and close() never settles.
    if (!redis.isReady) {
      try {
        redis.destroy();
      } catch {
        // already closed
      }
    } else {
      try {
        await redis.close();
      } catch {
        redis.destroy();
      }
    }
  };

  let runningGuard: { stop(): void } | undefined;
  try {
    if (!(await checkPoolRole(platformPool))) {
      logger.warn({}, "platform database unreachable at startup: its role is checked on connect");
    }
    // Not awaited: with an unreachable Redis connect() never settles. The client keeps reconnecting in the background.
    const connecting = redis.connect().catch((err: unknown) => {
      logger.error({ err }, "redis connect failed");
    });
    // Short bounded wait so the first requests after boot do not race the connection (no offline queue: a command
    // sent before `ready` fails, and rate-limited routes answer 503). An unreachable Redis costs at most this wait.
    await Promise.race([
      connecting,
      new Promise((resolve) => setTimeout(resolve, REDIS_BOOT_WAIT_MS)),
    ]);

    // Keeps object storage under the Cloudflare R2 free tier (ADR 0023); a plain store when the endpoint is not R2.
    const guard = guardFromEnv(storeFromEnv(env), env, {
      logger,
      onBlocked: captureQuotaBlocked,
    });
    runningGuard = guard;
    await guard.start();

    const tenancy = createTenancyPorts(pool);
    const identity = createIdentity({
      pool: identityPool,
      secret: env.AUTH_SECRET,
      baseURL: env.AUTH_URL,
      trustedOrigins: [...env.CORS_ORIGINS],
      mailer,
      consoleUrl: env.CONSOLE_URL,
      logger,
      rpId: env.AUTH_RP_ID,
      rpOrigins: origins,
      onPasswordReset: (userId) => revokeAllMcpGrants({ pool, identityPool }, userId),
      isPlatformAdmin: (userId) => tenancy.isPlatformAdmin(userId, uuidv7()),
      ...(env.STORE_MCP_URL === undefined
        ? {}
        : { mcp: mcpOptions(env.STORE_MCP_URL, env.CONSOLE_URL) }),
      ...(env.PLATFORM_MCP_URL === undefined
        ? {}
        : { platform: platformOptions(env.PLATFORM_MCP_URL, env.CONSOLE_URL) }),
    });
    const kernelRedis = nodeRedisKernel(redis);
    const app = createApp({
      modules: createModules(
        identity,
        { inviteSecret: env.INVITE_SECRET },
        { nonces: deviceNonces(kernelRedis), pinPepper: env.PIN_PEPPER },
        guard.store,
        { kek: Buffer.from(env.CUSTOMER_KEK, "base64url") },
        env.REALTIME_TICKET_SECRET !== undefined && env.REALTIME_URL !== undefined
          ? { secret: env.REALTIME_TICKET_SECRET, url: env.REALTIME_URL }
          : undefined,
        syncMetrics.onMetric,
        {
          ...(env.STOREFRONT_BASE_DOMAIN !== undefined && {
            baseDomain: env.STOREFRONT_BASE_DOMAIN,
          }),
          ...(env.STOREFRONT_MEDIA_BASE_URL !== undefined && {
            mediaBaseUrl: env.STOREFRONT_MEDIA_BASE_URL,
          }),
          shopperSecret: env.STOREFRONT_SHOPPER_SECRET,
          mailer,
          // Null while Redis is down: the dashboard shows no traffic instead of failing, the beacon answers 204.
          analytics: tenantAnalytics(() => (redis.isReady ? analyticsRedis : null)),
        },
        {
          ...simulatorPayments(env.PAYMENTS_SIMULATOR_SECRET, env.PAYMENTS_SIMULATOR_API_URL),
          ...(env.PAYMENT_LINK_BASE_URL !== undefined && {
            payLinkBaseUrl: env.PAYMENT_LINK_BASE_URL.replace(/\/+$/, ""),
          }),
        },
        entitlementTokens(env, pool),
        billingGateway(env.BILLING_GATEWAY_SECRET, env.BILLING_GATEWAY_API_URL),
        platformPool,
        nodeRedisCap(redis),
      ),
      pool,
      ...(readPool && { readPool }),
      redis,
      env,
      logger,
      auth: sessionResolver({
        sessions: identity,
        memberships: tenancy,
        platformAdmins: {
          isPlatformAdmin: (userId, requestId) => tenancy.isPlatformAdmin(userId, requestId),
          hasRecentPasskey: (sessionId, userId) =>
            hasRecentPasskey(identityPool, sessionId, userId),
        },
        cookieName: SESSION_COOKIE_NAME,
      }),
      policyRows: (tenantId, requestId) => tenancy.loadPolicyRows(tenantId, requestId),
      kernelRedis,
      identity,
      ...(env.STORE_MCP_URL !== undefined && {
        storeMcp: {
          resource: env.STORE_MCP_URL,
          issuer: `${env.AUTH_URL.replace(/\/+$/, "")}${AUTH_BASE_PATH}`,
          // This process serves the keys itself; AUTH_URL may not be reachable from inside.
          jwksUrl: `http://127.0.0.1:${String(env.PORT)}${AUTH_BASE_PATH}/jwks`,
          grants: createOAuthGrants(identityPool),
          memberships: tenancy,
          lookup: createCustomerContactLookup(
            {
              keyWrapper: envKeyWrapper(Buffer.from(env.CUSTOMER_KEK, "base64url")),
              refs: { tenantCountry },
            },
            pool,
          ),
        },
      }),
      idempotencyCache: redisIdempotencyCache(redis, logger, {
        onMetric: hooks.onMetric,
        macKey: env.AUTH_SECRET,
      }),
    });
    const server = serve({ fetch: app.fetch, port: env.PORT }, (info: AddressInfo) => {
      logger.info({ port: info.port }, "api listening");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const port = (server.address() as AddressInfo).port;

    let closing: Promise<void> | undefined;
    const close = (): Promise<void> =>
      (closing ??= (async () => {
        const grace = setTimeout(() => {
          if ("closeAllConnections" in server) server.closeAllConnections();
        }, CLOSE_GRACE_MS);
        grace.unref();
        try {
          await new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
            if ("closeIdleConnections" in server) server.closeIdleConnections();
          });
        } finally {
          clearTimeout(grace);
        }
        guard.stop();
        await teardown();
        logger.info("api stopped");
      })());
    return { port, close };
  } catch (err) {
    runningGuard?.stop();
    await teardown();
    throw err;
  }
}

/** The console pages of the OAuth flow. Sign-in is reached through the picker, which survives it. */
function mcpOptions(resource: string, consoleUrl: string) {
  const base = consoleUrl.replace(/\/+$/, "");
  const picker = `${base}/connect/business`;
  return {
    resource,
    loginPage: picker,
    tenantPage: picker,
    consentPage: `${base}/connect/consent`,
  };
}

/** The pre-registered client of the platform MCP (ADR 0055) and the console pages of its OAuth flow. */
function platformOptions(resource: string, consoleUrl: string) {
  const base = `${consoleUrl.replace(/\/+$/, "")}/connect/platform`;
  return {
    resource,
    passkeyPage: `${base}/passkey`,
    consentPage: `${base}/consent`,
    clientId: PLATFORM_MCP_CLIENT_ID,
    // Loopback only; the port of a native client may differ from the registered one.
    redirectUris: ["http://127.0.0.1:8976/callback", "http://localhost:8976/callback"],
  };
}

/**
 * wise-biz's own merchant gateway for platform invoices (ADR 0039). Only the simulator adapter exists today, so
 * production refuses the secret; a real provider adapter replaces this seam. Credentials never leave this call.
 */
function billingGateway(secret: string | undefined, apiUrl: string | undefined) {
  if (secret === undefined || apiUrl === undefined) return undefined;
  return {
    adapter: createSimulator({ secret, baseUrl: `${apiUrl.replace(/\/+$/, "")}/v1/billing/sim` }),
  };
}

/**
 * Dev gateway (ADR 0032): the in-memory simulator plus its HTTP surface, only when both the secret and the public API
 * URL are set (production refuses the secret). Otherwise no gateway: intents answer 404/unavailable.
 */
function simulatorPayments(secret: string | undefined, apiUrl: string | undefined) {
  if (secret === undefined || apiUrl === undefined) return { gateway: undefined };
  const sim = createSimulator({ secret, baseUrl: `${apiUrl.replace(/\/+$/, "")}/v1/payments/sim` });
  return {
    gateway: sim,
    sandbox: simulatorHandler(sim, secret),
    hostedPage: simulatorHostedPage(sim),
  };
}
