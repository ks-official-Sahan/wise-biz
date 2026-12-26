import { serve } from "@hono/node-server";
import { checkPoolRole, createPool } from "@wise-biz/db";
import {
  assertProductionEnv,
  assertTogether,
  cloudflareAccessEnv,
  defineEnv,
  mcpAuditEnv,
  observabilityEnv,
  platformMcpDbEnv,
  platformMcpEnv,
  redisEnv,
  storeMcpEnv,
} from "@wise-biz/env";
import { createPlatformGrants } from "@wise-biz/module-identity";
import { createTenancyPorts } from "@wise-biz/module-tenancy";
import { nodeRedisHit } from "@wise-biz/rate-limit";
import { createClient } from "redis";
import { z } from "zod";

import { createAccessGate } from "./access.ts";
import { authEndpoints, createPlatformMcp } from "./app.ts";
import { createLogger } from "./logger.ts";

import type { NetworkGate } from "./app.ts";

// No auth secret here: tokens are verified with the authorization server's public JWKS.
const ENV = {
  ...platformMcpDbEnv,
  ...redisEnv,
  ...observabilityEnv,
  ...mcpAuditEnv,
  ...platformMcpEnv,
  ...cloudflareAccessEnv,
  AUTH_URL: z.url(),
  AUTH_INTERNAL_URL: storeMcpEnv.AUTH_INTERNAL_URL,
  // Required here: this service is the resource the tokens are issued for.
  PLATFORM_MCP_URL: z.url(),
};

const ACCESS_KEYS = ["CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD"];
assertProductionEnv(process.env, ACCESS_KEYS);
const env = defineEnv(ENV);
assertTogether(env, ACCESS_KEYS);
const logger = createLogger(env.LOG_LEVEL);
const pool = createPool(env.DATABASE_PLATFORM_MCP_URL, {
  // The role's connection limit is 10.
  max: Math.min(env.DATABASE_POOL_MAX, 8),
  applicationName: "wb-mcp-platform",
  requireRole: "wb_platform_mcp",
});
if (!(await checkPoolRole(pool))) {
  logger.warn({}, "database unreachable at startup: its role is checked on each new connection");
}
// No offline queue: a call during an outage is refused at once instead of queued.
const redis = createClient({ url: env.REDIS_URL, disableOfflineQueue: true });
redis.on("error", (err: unknown) => {
  logger.warn({ errorClass: err instanceof Error ? err.name : "unknown" }, "redis error");
});
void redis.connect().catch(() => undefined);

// Both set, or neither and not in production (checked above): no setting turns the check off in production.
const { CF_ACCESS_TEAM_DOMAIN: teamDomain, CF_ACCESS_AUD: audience } = env;
let networkGate: NetworkGate = () => Promise.resolve(null);
if (teamDomain !== undefined && audience !== undefined) {
  networkGate = createAccessGate({ teamDomain, audience, logger });
} else {
  logger.warn({}, "no Cloudflare Access check: local development and tests only");
}

const server = serve(
  {
    fetch: createPlatformMcp({
      resource: env.PLATFORM_MCP_URL,
      ...authEndpoints(env.AUTH_URL, env.AUTH_INTERNAL_URL),
      networkGate,
      grants: createPlatformGrants(pool),
      admins: createTenancyPorts(pool),
      pool,
      redis: { hit: nodeRedisHit(redis) },
      clock: { now: () => Date.now() },
      logger,
      auditHashKey: env.MCP_AUDIT_HASH_KEY,
    }),
    port: env.PLATFORM_MCP_PORT,
  },
  ({ port }) => {
    logger.info({ port }, "platform mcp listening");
  },
);

const stop = () => {
  redis.destroy();
  server.close(() => void pool.end());
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
