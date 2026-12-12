import { devicePublicKey, quarantineDevice } from "@wise-biz/module-devices";
import { scanCountFromTerminal } from "@wise-biz/module-inventory";
import { receiveTransferFromTerminal } from "@wise-biz/module-procurement";
import {
  cashMovement,
  closeShift,
  completeReturn,
  completeSale,
  openDrawer,
  openShift,
  recordOverride,
  voidSale,
} from "@wise-biz/module-sales";

import { ordersPorts } from "./orders-ports.ts";
import { procurementRefs, procurementStock } from "./procurement-ports.ts";
import { salesPorts } from "./sales-ports.ts";

import type { createCustomers } from "@wise-biz/module-customers";
import type { TerminalCountPorts } from "@wise-biz/module-inventory";
import type { createOrders } from "@wise-biz/module-orders";
import type { TerminalReceivePorts } from "@wise-biz/module-procurement";
import type { GatewayTenderPort } from "@wise-biz/module-sales";
import type { OnSyncMetric, SyncPorts } from "@wise-biz/module-sync";
import type { ObjectStore } from "@wise-biz/storage";

/** The customers module's terminal entry point (the same instance that serves its routes). */
export type CustomersTerminal = Pick<ReturnType<typeof createCustomers>, "createFromTerminal">;
/** The orders module's terminal entry points (advance, complete, redeem quote). */
export type OrdersTerminal = ReturnType<typeof createOrders>["terminal"];

/** Till count scans: the same operator check as orders; a location's branch is one primary-key lookup in tenancy. */
export const countPorts: TerminalCountPorts = {
  operators: ordersPorts.operators,
  locationBranch: async (tx, tenantId, locationId) => {
    const r = await tx.query<{ branch_id: string | null }>(
      "select branch_id from tenancy.locations where tenant_id = $1 and id = $2",
      [tenantId, locationId],
    );
    return r.rows[0]?.branch_id ?? null;
  },
};

/** Till transfer receipts: the count ports' checks plus procurement's own stock and refs ports. */
export const receivePorts: TerminalReceivePorts = {
  ...countPorts,
  stock: procurementStock,
  refs: procurementRefs,
};

/**
 * Sync verifies a terminal's signed commands and hands each to the module that owns it. Wired here so sync never
 * imports sales or devices: the handlers, the device key lookup and the quarantine are the only seams.
 */
export const createSyncPorts = (
  store: ObjectStore,
  customers: CustomersTerminal,
  orders: OrdersTerminal,
  onMetric?: OnSyncMetric,
  /** Payments' QR facet: sales claims terminal captures and refunds them on void or return (P2-08b-3). */
  gateway?: GatewayTenderPort,
): SyncPorts => {
  const sales = gateway === undefined ? salesPorts : { ...salesPorts, gateway };
  return {
    ...(onMetric === undefined ? {} : { onMetric }),
    handlers: {
      complete_sale: (tx, t, cmd) => completeSale(tx, sales, t, cmd),
      complete_return: (tx, t, cmd) => completeReturn(tx, sales, t, cmd),
      void_sale: (tx, t, cmd) => voidSale(tx, sales, t, cmd),
      open_shift: (tx, t, cmd) => openShift(tx, salesPorts, t, cmd),
      close_shift: (tx, t, cmd) => closeShift(tx, salesPorts, t, cmd),
      open_drawer: (tx, t, cmd) => openDrawer(tx, salesPorts, t, cmd),
      cash_movement: (tx, t, cmd) => cashMovement(tx, salesPorts, t, cmd),
      record_override: (tx, t, cmd) => recordOverride(tx, salesPorts, t, cmd),
      create_customer: (tx, t, cmd) => customers.createFromTerminal(tx, t, cmd),
      advance_order: (tx, t, cmd) => orders.advance(tx, t, cmd),
      complete_order: (tx, t, cmd) => orders.complete(tx, t, cmd),
      redeem_quote: (tx, t, cmd) => orders.redeemQuote(tx, t, cmd),
      count_scans: (tx, t, cmd) => scanCountFromTerminal(tx, countPorts, t, cmd),
      receive_transfer: (tx, t, cmd) => receiveTransferFromTerminal(tx, receivePorts, t, cmd),
    },
    deviceKey: devicePublicKey,
    quarantine: quarantineDevice,
    // Stock changes are scoped by location and tenancy owns locations: one indexed query, in the caller's tenant tx.
    branchLocations: async (tx, tenantId, branchId) => {
      const r = await tx.query<{ id: string }>(
        "select id from tenancy.locations where tenant_id = $1 and branch_id = $2 order by id",
        [tenantId, branchId],
      );
      return r.rows.map((x) => x.id);
    },
    store,
  };
};
