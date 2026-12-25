import { serve } from "@hono/node-server";
import { createPool } from "@wise-biz/db";
import {
  assertProductionEnv,
  customerEnv,
  databaseEnv,
  defineEnv,
  identityDbEnv,
  observabilityEnv,
  redisEnv,
} from "@wise-biz/env";
import { createEntitlementStore } from "@wise-biz/module-billing";
import { createCustomerContactLookup, envKeyWrapper } from "@wise-biz/module-customers";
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
  ...customerEnv,
  AUTH_URL: z.url(),
  STORE_MCP_URL: z.url(),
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
// Customer data keys load outside the tool's transaction, so on their own small pool.
const keyPool = createPool(env.DATABASE_URL, { max: 2, applicationName: "wb-mcp-keys" });
const customerContact = createCustomerContactLookup(
  {
    keyWrapper: envKeyWrapper(Buffer.from(env.CUSTOMER_KEK, "base64url")),
    // Same bridge as apps/api: the tenant row is tenancy's; customers only asks for the country.
    refs: {
      tenantCountry: async (tx, tenantId) => {
        const r = await tx.query<{ country: string | null }>(
          "select country from tenancy.tenants where tenant_id = $1",
          [tenantId],
        );
        return r.rows[0]?.country ?? null;
      },
    },
  },
  keyPool,
);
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
      customerContact,
    }),
    port: env.STORE_MCP_PORT,
  },
  ({ port }) => {
    logger.info({ port }, "store mcp listening");
  },
);

const stop = () => {
  redis.destroy();
  server.close(() => void Promise.all([pool.end(), identityPool.end(), keyPool.end()]));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
