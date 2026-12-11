import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import {
  createCustomerFromTerminal,
  findOrCreateCustomerByEmail,
} from "./application/customers.ts";
import { createFieldCrypto } from "./crypto/index.ts";
import { CUSTOMERS_EVENTS } from "./events.ts";
import { mountRoutes } from "./http.ts";

import type { ShopperCustomerContext, TerminalCustomerContext } from "./application/customers.ts";
import type { FieldCrypto } from "./crypto/index.ts";
import type { CustomersDeps } from "./port.ts";
import type { CreateCustomerCommand } from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";
import type { WbModule } from "@wise-biz/module-kit";

export { createFieldCrypto, envKeyWrapper } from "./crypto/index.ts";
export type { FieldCrypto, KeyWrapper } from "./crypto/index.ts";
export type { CustomersDeps, CustomersRefsPort } from "./port.ts";
export {
  CUSTOMERS_TOPIC,
  ConsentRecordedV1,
  CustomerCreatedV1,
  CustomerErasedV1,
  CustomerMergedV1,
  CustomerUpdatedV1,
  GroupUpsertedV1,
} from "./events.ts";

export { CUSTOMER_STATS_CONSUMER, createCustomerStatsConsumer } from "./consumer.ts";
export { runCampaignSends } from "./jobs/campaigns.ts";
export { customerEmail } from "./jobs/contact.ts";
export type { CampaignJobDeps, CampaignMailer } from "./jobs/campaigns.ts";
export { CampaignQueuedV1, CampaignSentV1 } from "./events.ts";

export type { ShopperCustomerContext, TerminalCustomerContext } from "./application/customers.ts";

/**
 * Customer profiles with encrypted PII, groups, addresses and consent records, plus the terminal's quick-create.
 * One FieldCrypto (key cache) serves both: it binds to the pool when the routes mount.
 */
export function createCustomers(deps: CustomersDeps): {
  module: WbModule;
  createFromTerminal(
    tx: TxHandle,
    t: TerminalCustomerContext,
    cmd: CreateCustomerCommand,
  ): ReturnType<typeof createCustomerFromTerminal>;
  findOrCreateByEmail(
    tx: TxHandle,
    t: ShopperCustomerContext,
    email: string,
  ): ReturnType<typeof findOrCreateCustomerByEmail>;
} {
  let crypto: FieldCrypto | undefined;
  const module = defineModule({
    name: "customers",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: definePermissions("customers", ["read", "write", "export", "erase", "merge"]),
    events: [...CUSTOMERS_EVENTS],
    routes: (app, mdeps) => {
      crypto = createFieldCrypto(deps.keyWrapper, mdeps.pool);
      mountRoutes(app, mdeps, deps, crypto);
    },
  });
  return {
    module,
    createFromTerminal: (tx, t, cmd) => {
      if (crypto === undefined) throw new Error("customers routes are not mounted");
      return createCustomerFromTerminal(tx, { ports: deps, crypto }, t, cmd);
    },
    findOrCreateByEmail: (tx, t, email) => {
      if (crypto === undefined) throw new Error("customers routes are not mounted");
      return findOrCreateCustomerByEmail(tx, { ports: deps, crypto }, t, email);
    },
  };
}

export const createCustomersModule = (deps: CustomersDeps): WbModule =>
  createCustomers(deps).module;
