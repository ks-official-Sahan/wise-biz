import { serve } from "@hono/node-server";
import { createPool } from "@wise-biz/db";
import {
  assertProductionEnv,
  databaseEnv,
  defineEnv,
  identityDbEnv,
  mcpAuditEnv,
  observabilityEnv,
  redisEnv,
} from "@wise-biz/env";
import { createEntitlementStore } from "@wise-biz/module-billing";
import { AUTH_BASE_PATH, createOAuthGrants } from "@wise-biz/module-identity";
import { createTenancyPorts } from "@wise-biz/module-tenancy";
import { nodeRedisHit } from "@wise-biz/rate-limit";
import pino from "pino";
import { createClient } from "redis";
import { z } from "zod";

import { createStoreMcp } from "./app.ts";
import { nodeRedisConfirmations } from "./redis.ts";

// No auth secret here: tokens are verified with the authorization server's public JWKS.
const ENV = {
  ...databaseEnv,
  ...identityDbEnv,
  ...redisEnv,
  ...observabilityEnv,
  ...mcpAuditEnv,
  AUTH_URL: z.url(),
  STORE_MCP_URL: z.url(),
  AUTH_INTERNAL_URL: z.url().optional(),
  STORE_MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3003),
};

assertProductionEnv();
const env = defineEnv(ENV);
const logger = pino({ level: env.LOG_LEVEL });
const pool = createPool(env.DATABASE_URL, {
  max: env.DATABASE_POOL_MAX,
  applicationName: "wb-mcp",
});
const identityPool = createPool(env.DATABASE_IDENTITY_URL, {
  max: Math.min(env.DATABASE_POOL_MAX, 10),
  applicationName: "wb-mcp-identity",
});
// No offline queue: a call during an outage is refused at once instead of queued.
const redis = createClient({ url: env.REDIS_URL, disableOfflineQueue: true });
redis.on("error", (err: unknown) => {
  logger.warn({ errorClass: err instanceof Error ? err.name : "unknown" }, "redis error");
});
void redis.connect().catch(() => undefined);
const clock = { now: () => Date.now() };
const issuer = `${env.AUTH_URL.replace(/\/+$/, "")}${AUTH_BASE_PATH}`;

const server = serve(
  {
    fetch: createStoreMcp({
      resource: env.STORE_MCP_URL,
      issuer,
      jwksUrl: `${issuer}/jwks`,
      grants: createOAuthGrants(identityPool),
      memberships: createTenancyPorts(pool),
      entitlements: createEntitlementStore({ pool, clock }),
      pool,
      redis: { hit: nodeRedisHit(redis), ...nodeRedisConfirmations(redis) },
      clock,
      logger,
      // Without an internal address (local dev outside compose) there is no default the API answers on.
      apiUrl: env.AUTH_INTERNAL_URL ?? env.AUTH_URL,
      auditHashKey: env.MCP_AUDIT_HASH_KEY,
    }),
    port: env.STORE_MCP_PORT,
  },
  ({ port }) => {
    logger.info({ port }, "store mcp listening");
  },
);

const stop = () => {
  redis.destroy();
  server.close(() => void Promise.all([pool.end(), identityPool.end()]));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
