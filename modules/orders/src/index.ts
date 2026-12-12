import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { balanceDue, recordGatewayPayment } from "./application/gateway.ts";
import { createFromStorefront, getForShopper } from "./application/storefront.ts";
import {
  advanceFromTerminal,
  completeFromTerminal,
  redeemQuoteFromTerminal,
} from "./application/terminal.ts";
import { ORDERS_EVENTS } from "./events.ts";
import { mountRoutes } from "./http.ts";

import type { ShopperOrderContext, ShopperOrderInput } from "./application/storefront.ts";
import type { TerminalOrderContext } from "./application/terminal.ts";
import type { OrdersDeps } from "./port.ts";
import type {
  AdvanceOrderCommand,
  CompleteOrderCommand,
  RedeemQuoteCommand,
} from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";
import type { WbModule } from "@wise-biz/module-kit";

export {
  ORDERS_TOPIC,
  QuoteRedeemedV1,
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
export type { TerminalOrderContext, Applied } from "./application/terminal.ts";
export type { ShopperOrderContext, ShopperOrderInput } from "./application/storefront.ts";
export type { BalanceDue, GatewayPayment, GatewayPaymentResult } from "./application/gateway.ts";
export type { OrderView } from "./application/orders.ts";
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

/**
 * Quotes, orders, stock reservations, payments and layaway (stock and prices come through ports). `terminal` applies the
 * till's signed commands (sync calls it inside its transaction) and runs the same order rules as the console.
 */
export function createOrders(deps: OrdersDeps): {
  module: WbModule;
  terminal: {
    advance(
      tx: TxHandle,
      t: TerminalOrderContext,
      cmd: AdvanceOrderCommand,
    ): ReturnType<typeof advanceFromTerminal>;
    complete(
      tx: TxHandle,
      t: TerminalOrderContext,
      cmd: CompleteOrderCommand,
    ): ReturnType<typeof completeFromTerminal>;
    redeemQuote(
      tx: TxHandle,
      t: TerminalOrderContext,
      cmd: RedeemQuoteCommand,
    ): ReturnType<typeof redeemQuoteFromTerminal>;
  };
  /** The storefront's pay-at-pickup orders (the public routes call these inside their transaction). */
  storefront: {
    create(
      tx: TxHandle,
      t: ShopperOrderContext,
      input: ShopperOrderInput,
    ): ReturnType<typeof createFromStorefront>;
    get(tx: TxHandle, t: ShopperOrderContext, id: string): ReturnType<typeof getForShopper>;
  };
  /** The payments module's port: balance for an intent, and gateway-confirmed payments (inside its transaction). */
  payments: {
    balanceDue: typeof balanceDue;
    recordGatewayPayment: typeof recordGatewayPayment;
  };
} {
  const module = defineModule({
    name: "orders",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: definePermissions("orders", ["read", "write", "fulfil", "refund"]),
    events: [...ORDERS_EVENTS],
    routes: (app, mdeps) => {
      mountRoutes(app, mdeps, deps);
    },
  });
  return {
    module,
    terminal: {
      advance: (tx, t, cmd) => advanceFromTerminal(tx, deps, t, cmd),
      complete: (tx, t, cmd) => completeFromTerminal(tx, deps, t, cmd),
      redeemQuote: (tx, t, cmd) => redeemQuoteFromTerminal(tx, deps, t, cmd),
    },
    storefront: {
      create: (tx, t, input) => createFromStorefront(tx, deps, t, input),
      get: (tx, t, id) => getForShopper(tx, t, id),
    },
    payments: { balanceDue, recordGatewayPayment },
  };
}
