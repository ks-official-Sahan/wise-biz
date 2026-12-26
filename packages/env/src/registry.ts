import {
  authEnv,
  chainerEnv,
  cloudflareAccessEnv,
  consoleEnv,
  storeMcpEnv,
  platformMcpEnv,
  customerEnv,
  mcpAuditEnv,
  mcpIdentityDbEnv,
  storeMcpDbEnv,
  platformMcpDbEnv,
  entitlementEnv,
  paymentsEnv,
  databaseEnv,
  demoSeedEnv,
  httpEnv,
  identityDbEnv,
  platformDbEnv,
  inviteEnv,
  pinEnv,
  eventBusEnv,
  kafkaEnv,
  mailEnv,
  observabilityEnv,
  realtimeEnv,
  redisEnv,
  storageEnv,
  storefrontEnv,
  shopperEnv,
  webauthnEnv,
  workerEnv,
} from "./fragments.ts";

import type { z } from "zod";

export type EnvShape = Readonly<Record<string, z.ZodType>>;

export const ALL_ENV_FRAGMENTS = {
  database: databaseEnv,
  redis: redisEnv,
  eventBus: eventBusEnv,
  kafka: kafkaEnv,
  auth: authEnv,
  storage: storageEnv,
  observability: observabilityEnv,
  http: httpEnv,
  worker: workerEnv,
  chainer: chainerEnv,
  realtime: realtimeEnv,
  identityDb: identityDbEnv,
  platformDb: platformDbEnv,
  mcpIdentityDb: mcpIdentityDbEnv,
  storeMcpDb: storeMcpDbEnv,
  platformMcpDb: platformMcpDbEnv,
  mail: mailEnv,
  invite: inviteEnv,
  pin: pinEnv,
  console: consoleEnv,
  storeMcp: storeMcpEnv,
  platformMcp: platformMcpEnv,
  cloudflareAccess: cloudflareAccessEnv,
  customer: customerEnv,
  mcpAudit: mcpAuditEnv,
  entitlement: entitlementEnv,
  webauthn: webauthnEnv,
  storefront: storefrontEnv,
  shopper: shopperEnv,
  payments: paymentsEnv,
  demoSeed: demoSeedEnv,
} as const satisfies Record<string, EnvShape>;

export interface EnvKeyInfo {
  readonly key: string;
  readonly fragment: string;
  readonly required: boolean;
}

/** Enumerate every key with its fragment; required = no default and not optional. */
export function envKeys(fragments: Readonly<Record<string, EnvShape>>): EnvKeyInfo[] {
  const out: EnvKeyInfo[] = [];
  for (const [fragment, shape] of Object.entries(fragments)) {
    for (const [key, schema] of Object.entries(shape)) {
      out.push({ key, fragment, required: !schema.safeParse(undefined).success });
    }
  }
  return out;
}
