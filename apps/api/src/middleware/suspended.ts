import { DomainError, toProblem } from "@wise-biz/errors";

import { PLATFORM_PATH } from "../kernel/platform.ts";
import { problemResponse } from "../problem.ts";

import type { AppEnv, EntitlementPort } from "@wise-biz/module-kit";
import type { MiddlewareHandler } from "hono";

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** A suspended tenant can still pay, sign in/out, switch tenant and create another business. Billing commands guard themselves in runCommand. */
const OPEN_PREFIXES = [
  "/v1/billing/",
  "/v1/auth/",
  `${PLATFORM_PATH}/`,
  "/v1/tenancy/switch",
  "/v1/tenancy/tenants",
];

/**
 * Spec #21: "Suspended blocks console writes except billing." Runs on every console write, so routes that skip
 * `runCommand` are covered too. Signed terminals (`device` set) are never cut off: an open shift keeps selling.
 * Runs before the permission check (ADR 0042), so a suspended tenant sees 402 on any write.
 */
export function suspendedGuard(
  entitlements: Pick<EntitlementPort, "suspended">,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const tenant = c.get("tenant");
    if (
      !UNSAFE.has(c.req.method) ||
      tenant === undefined ||
      c.get("device") !== undefined ||
      OPEN_PREFIXES.some((p) => c.req.path.startsWith(p)) ||
      !(await entitlements.suspended(tenant.tenantId))
    ) {
      return next();
    }
    return problemResponse(
      c,
      toProblem(
        new DomainError(
          "ENTITLEMENT_REQUIRED",
          "Your subscription is suspended. Pay the outstanding invoice in Billing to continue.",
        ),
        c.get("requestId"),
      ),
    );
  };
}
