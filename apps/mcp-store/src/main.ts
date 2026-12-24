import { serve } from "@hono/node-server";
import { createPool } from "@wise-biz/db";
import {
  assertProductionEnv,
  databaseEnv,
  defineEnv,
  identityDbEnv,
  observabilityEnv,
} from "@wise-biz/env";
import { AUTH_BASE_PATH, createOAuthGrants } from "@wise-biz/module-identity";
import { createTenancyPorts } from "@wise-biz/module-tenancy";
import { z } from "zod";

import { createStoreMcp } from "./app.ts";
import { createLogger } from "./logger.ts";

// No auth secret here: tokens are verified with the authorization server's public JWKS.
const ENV = {
  ...databaseEnv,
  ...identityDbEnv,
  ...observabilityEnv,
  AUTH_URL: z.url(),
  STORE_MCP_URL: z.url(),
  STORE_MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3003),
};

assertProductionEnv();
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
const issuer = `${env.AUTH_URL.replace(/\/+$/, "")}${AUTH_BASE_PATH}`;

const server = serve(
  {
    fetch: createStoreMcp({
      resource: env.STORE_MCP_URL,
      issuer,
      jwksUrl: `${issuer}/jwks`,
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
