import { serve } from "@hono/node-server";
import { createPool } from "@wise-biz/db";
import {
  assertProductionEnv,
  databaseEnv,
  defineEnv,
  identityDbEnv,
  observabilityEnv,
} from "@wise-biz/env";
import { createOAuthGrants } from "@wise-biz/module-identity";
import { createTenancyPorts } from "@wise-biz/module-tenancy";
import { z } from "zod";

import { authEndpoints, createStoreMcp } from "./app.ts";
import { createLogger } from "./logger.ts";

// No auth secret here: tokens are verified with the authorization server's public JWKS.
const ENV = {
  ...databaseEnv,
  ...identityDbEnv,
  ...observabilityEnv,
  AUTH_URL: z.url(),
  STORE_MCP_URL: z.url(),
  // Where this service reaches the authorization server inside the network, for the JWKS only (default AUTH_URL).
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

const server = serve(
  {
    fetch: createStoreMcp({
      resource: env.STORE_MCP_URL,
      ...authEndpoints(env.AUTH_URL, env.AUTH_INTERNAL_URL),
      grants: createOAuthGrants(identityPool),
      memberships: createTenancyPorts(pool),
      logger,
    }),
    port: env.STORE_MCP_PORT,
  },
  ({ port }) => {
    logger.info({ port }, "store mcp listening");
  },
);

const stop = () => {
  server.close(() => void Promise.all([pool.end(), identityPool.end()]));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
