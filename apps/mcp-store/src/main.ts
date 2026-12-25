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
import { createOAuthGrants } from "@wise-biz/module-identity";
import { createTenancyPorts } from "@wise-biz/module-tenancy";
import { nodeRedisHit } from "@wise-biz/rate-limit";
import { createClient } from "redis";
import { z } from "zod";

import { authEndpoints, createStoreMcp } from "./app.ts";
import { createLogger } from "./logger.ts";
import { nodeRedisConfirmations } from "./redis.ts";
import { aiProviders } from "./tools/explain-metric.ts";

// No auth secret here: tokens are verified with the authorization server's public JWKS.
const ENV = {
  ...databaseEnv,
  ...identityDbEnv,
  ...redisEnv,
  ...observabilityEnv,
  ...mcpAuditEnv,
  AUTH_URL: z.url(),
  STORE_MCP_URL: z.url(),
  // Where this service reaches the API inside the network: JWKS and the internal customer lookup (default AUTH_URL).
  AUTH_INTERNAL_URL: z.url().optional(),
  STORE_MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3003),
};

assertProductionEnv(process.env, []);
const env = defineEnv(ENV);
const logger = createLogger(env.LOG_LEVEL);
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

const server = serve(
  {
    fetch: createStoreMcp({
      resource: env.STORE_MCP_URL,
      ...authEndpoints(env.AUTH_URL, env.AUTH_INTERNAL_URL),
      grants: createOAuthGrants(identityPool),
      memberships: createTenancyPorts(pool),
      entitlements: createEntitlementStore({ pool, clock }),
      pool,
      redis: { hit: nodeRedisHit(redis), ...nodeRedisConfirmations(redis) },
      clock,
      ai: { providers: aiProviders() },
      logger,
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
