import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { ORDERS_EVENTS } from "./events.ts";
import { mountRoutes } from "./http.ts";

import type { OrdersDeps } from "./port.ts";
import type { WbModule } from "@wise-biz/module-kit";

export {
  ORDERS_TOPIC,
  OrderCancelledV1,
  OrderCompletedV1,
  OrderCreatedV1,
  OrderStatusChangedV1,
  PaymentRecordedV1,
  QuoteConvertedV1,
  QuoteCreatedV1,
} from "./events.ts";
export { runOrderExpirySweep } from "./jobs.ts";
export type { ExpireDeps } from "./jobs.ts";
export { runCustomerMessages } from "./send-messages.ts";
export type { MessagesDeps } from "./send-messages.ts";
export type {
  DocsPort,
  HoldLine,
  InventoryPort,
  OrdersDeps,
  PricedCart,
  PricingPort,
  RefsPort,
} from "./port.ts";

/** Quotes, orders, stock reservations, payments and layaway (stock and prices come through ports). */
export function createOrdersModule(deps: OrdersDeps): WbModule {
  return defineModule({
    name: "orders",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: definePermissions("orders", ["read", "write", "fulfil", "refund"]),
    events: [...ORDERS_EVENTS],
    routes: (app, mdeps) => {
      mountRoutes(app, mdeps, deps);
    },
  });
}
