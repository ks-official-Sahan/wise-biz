import { join } from "node:path";

import { BILLING_EVENTS } from "@wise-biz/contracts";
import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { mountRoutes } from "./http.ts";
import { mountPlatformRoutes } from "./platform.ts";

import type { EntitlementStore } from "./entitlement-store.ts";
import type { WbModule } from "@wise-biz/module-kit";

export { createTokenIssuer } from "./token-issuer.ts";
export type { TokenIssuer } from "./token-issuer.ts";
export { runDowngrades } from "./downgrade.ts";
export type { DowngradeDeps } from "./downgrade.ts";
export { createBillingUsageConsumer } from "./consumer.ts";
export {
  DEFAULT_SETTINGS,
  nextStep,
  readSettings,
  runLifecycle,
  subscriptionSuspended,
} from "./lifecycle.ts";
export type { LifecycleDeps, LifecycleResult, LifecycleSettings } from "./lifecycle.ts";
export { createEntitlementStore } from "./entitlement-store.ts";
export type { EntitlementInputs, EntitlementStore } from "./entitlement-store.ts";

/**
 * Plans, subscriptions, grants (HTTP under /v1/billing). The API builds one `createEntitlementStore` and hands it to
 * every module as `deps.entitlements`, so the Billing page and the 402 check read one cache.
 */
export function createBillingModule(): WbModule {
  return defineModule({
    name: "billing",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: definePermissions("billing", ["view", "manage"]),
    events: [...BILLING_EVENTS],
    routes: (app, deps) => {
      const store = deps.entitlements;
      if (store === undefined || !("summary" in store)) {
        throw new Error("billing needs deps.entitlements built by createEntitlementStore");
      }
      mountRoutes(app, store as EntitlementStore);
      mountPlatformRoutes(app, deps, store as EntitlementStore);
    },
  });
}
