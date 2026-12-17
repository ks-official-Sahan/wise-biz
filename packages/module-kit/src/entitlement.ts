import { DomainError } from "@wise-biz/errors";

import { requireTenant } from "./authz.ts";

import type { AppEnv, ModuleDeps } from "./types.ts";
import type { Context } from "hono";

/**
 * Authenticate (401/404), then require the tenant's plan to include `key`; else 402 ENTITLEMENT_REQUIRED naming the
 * key. No port configured is a wiring bug, so it fails closed.
 */
export async function requireEntitlement(
  c: Context<AppEnv>,
  deps: ModuleDeps,
  key: string,
): Promise<void> {
  const { tenantId } = requireTenant(c);
  if (deps.entitlements === undefined) {
    throw new DomainError("INTERNAL", "entitlement declared but no entitlement port configured");
  }
  if (!(await deps.entitlements.isEnabled(tenantId, key))) {
    const plans = await deps.entitlements.plansWith(tenantId, key);
    throw new DomainError("ENTITLEMENT_REQUIRED", `Your plan does not include "${key}"`, {
      details: { entitlement: { key, plans } },
    });
  }
}
