import { join } from "node:path";

import { BILLING_EVENTS } from "@wise-biz/contracts";
import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { mountRoutes } from "./http.ts";
import { mountInvoiceRoutes, mountPlatformInvoiceRoutes } from "./invoices.ts";
import { mountPlatformRoutes, staffOnly } from "./platform.ts";

import type { EntitlementStore } from "./entitlement-store.ts";
import type { InvoiceGateway } from "./invoices.ts";
import type { PlatformOptions } from "./platform.ts";
import type { WbModule } from "@wise-biz/module-kit";

export type { InvoiceGateway } from "./invoices.ts";
export { settleInvoice, priceInvoice, prorateUpgrade } from "./invoices.ts";
export { createTokenIssuer } from "./token-issuer.ts";
export type { TokenIssuer } from "./token-issuer.ts";
export { runDowngrades } from "./downgrade.ts";
export { extendTrial, restoreSnapshot } from "./trial.ts";
export type { PlatformCommand, PlatformDeps, PlatformResult } from "./trial.ts";
export { runUsageInvoices, previousPeriod } from "./usage-invoice.ts";
export type { UsageInvoiceDeps } from "./usage-invoice.ts";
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
export { createEntitlementStore, readTenantPlan } from "./entitlement-store.ts";
export { listTenantGrants } from "./platform.ts";
export type { EntitlementInputs, EntitlementStore } from "./entitlement-store.ts";

/**
 * Plans, subscriptions, grants (HTTP under /v1/billing). The API builds one `createEntitlementStore` and hands it to
 * every module as `deps.entitlements`, so the Billing page and the 402 check read one cache.
 */
export function createBillingModule(
  opts: PlatformOptions & { gateway?: InvoiceGateway } = {},
): WbModule {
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
      mountPlatformRoutes(app, deps, store as EntitlementStore, opts);
      const invalidate = (t: string) => {
        (store as EntitlementStore).invalidate(t);
      };
      mountPlatformInvoiceRoutes(app, deps, staffOnly, invalidate);
      mountInvoiceRoutes(app, deps, opts.gateway, invalidate);
    },
  });
}
