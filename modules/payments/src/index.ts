import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { PAYMENT_EVENTS } from "./events.ts";
import { mountPaymentsRoutes } from "./http.ts";

import type { PaymentsDeps } from "./port.ts";

export * from "./events.ts";
export { transition, isOpen } from "./domain.ts";
export type { Decision, IntentState } from "./domain.ts";
export {
  EXPIRY_SCAN_SQL,
  MAX_REFUND_ATTEMPTS,
  REFUND_SCAN_SQL,
  runExpiry,
  runRefunds,
  runSettlement,
} from "./jobs.ts";
export type { JobDeps } from "./jobs.ts";
export type { OrderPaymentPort, PaymentsDeps } from "./port.ts";
export type { IntentView } from "./schemas.ts";

export const PAYMENTS_PERMISSIONS = definePermissions("payments", ["read", "write", "refund"]);

/** Online payments (P2-08a, ADR 0032): intents, signed webhook, refunds. Jobs are wired by apps/workers. */
export function createPayments(deps: PaymentsDeps) {
  const module = defineModule({
    name: "payments",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: PAYMENTS_PERMISSIONS,
    events: PAYMENT_EVENTS,
    routes: (app, d) => {
      mountPaymentsRoutes(app, d, deps);
    },
  });
  return { module };
}
