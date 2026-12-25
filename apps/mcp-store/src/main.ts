import { serve } from "@hono/node-server";
import { checkPoolRole, createPool } from "@wise-biz/db";
import {
  assertProductionEnv,
  defineEnv,
  mcpAuditEnv,
  mcpIdentityDbEnv,
  observabilityEnv,
  redisEnv,
  storeMcpDbEnv,
  storeMcpEnv,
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
  ...storeMcpDbEnv,
  ...mcpIdentityDbEnv,
  ...redisEnv,
  ...observabilityEnv,
  ...mcpAuditEnv,
  ...storeMcpEnv,
  AUTH_URL: z.url(),
  // Required here: this service is the resource the tokens are issued for.
  STORE_MCP_URL: z.url(),
};

assertProductionEnv(process.env, []);
const env = defineEnv(ENV);
const logger = createLogger(env.LOG_LEVEL);
const pool = createPool(env.DATABASE_STORE_MCP_URL, {
  max: env.DATABASE_POOL_MAX,
  applicationName: "wb-mcp",
  requireRole: "wb_store_mcp",
});
if (!(await checkPoolRole(pool))) {
  logger.warn({}, "database unreachable at startup: its role is checked on each new connection");
}
const identityPool = createPool(env.DATABASE_MCP_IDENTITY_URL, {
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
