import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { EarnRuleChangedV1, LOYALTY_EVENTS } from "./events.ts";
import { mountRoutes } from "./http.ts";

import type { WbModule } from "@wise-biz/module-kit";

export { EarnRuleChangedV1, LOYALTY_EVENTS, LOYALTY_TOPIC } from "./events.ts";
export { createLoyaltyConsumer, LOYALTY_CONSUMER } from "./consumer.ts";
export type { LoyaltyConsumer } from "./consumer.ts";
export { post } from "./ledger.ts";
export { runAbandonSweep, runExpirySweep } from "./jobs.ts";
export type { JobDeps } from "./jobs.ts";
export type { AccountState, EntryKind, LedgerEntry, PostResult } from "./ledger.ts";

/** Loyalty points ledger, tiers, rewards, settings and redemptions (HTTP under /v1/loyalty). */
export function createLoyaltyModule(): WbModule {
  return defineModule({
    name: "loyalty",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: definePermissions("loyalty", ["read", "write", "redeem", "adjust"]),
    events: [...LOYALTY_EVENTS, EarnRuleChangedV1],
    routes: (app, deps) => {
      mountRoutes(app, deps);
    },
  });
}
