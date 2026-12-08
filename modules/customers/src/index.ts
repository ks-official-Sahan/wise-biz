import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { createFieldCrypto } from "./crypto/index.ts";
import { CUSTOMERS_EVENTS } from "./events.ts";
import { mountRoutes } from "./http.ts";

import type { CustomersDeps } from "./port.ts";
import type { WbModule } from "@wise-biz/module-kit";

export { envKeyWrapper } from "./crypto/index.ts";
export type { KeyWrapper } from "./crypto/index.ts";
export type { CustomersDeps, CustomersRefsPort } from "./port.ts";
export {
  CUSTOMERS_TOPIC,
  ConsentRecordedV1,
  CustomerCreatedV1,
  CustomerErasedV1,
  CustomerUpdatedV1,
  GroupUpsertedV1,
} from "./events.ts";

/** Customer profiles with encrypted PII, groups, addresses and consent records. */
export function createCustomersModule(deps: CustomersDeps): WbModule {
  return defineModule({
    name: "customers",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: definePermissions("customers", ["read", "write", "export", "erase"]),
    events: [...CUSTOMERS_EVENTS],
    routes: (app, mdeps) => {
      mountRoutes(app, mdeps, deps, createFieldCrypto(deps.keyWrapper, mdeps.pool));
    },
  });
}
