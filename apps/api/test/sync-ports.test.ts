import { describe, expect, it, vi } from "vitest";

import { salesPorts } from "../src/sales-ports.ts";
import { countPorts, createSyncPorts, receivePorts } from "../src/sync-ports.ts";

import type { ObjectStore } from "@wise-biz/storage";

// The handlers only delegate to the sales module with the sales ports: stub the module and check the wiring.
const sales = vi.hoisted(() => ({
  cashMovement: vi.fn(() => "cashMovement"),
  closeShift: vi.fn(() => "closeShift"),
  completeReturn: vi.fn(() => "completeReturn"),
  completeSale: vi.fn(() => "completeSale"),
  openDrawer: vi.fn(() => "openDrawer"),
  openShift: vi.fn(() => "openShift"),
  recordOverride: vi.fn(() => "recordOverride"),
  voidSale: vi.fn(() => "voidSale"),
}));
vi.mock("@wise-biz/module-sales", () => sales);
const inventory = vi.hoisted(() => ({ scanCountFromTerminal: vi.fn(() => "scanCount") }));
vi.mock("@wise-biz/module-inventory", async (orig) => ({
  ...(await orig<object>()),
  ...inventory,
}));
const procurement = vi.hoisted(() => ({
  receiveTransferFromTerminal: vi.fn(() => "receiveTransfer"),
}));
vi.mock("@wise-biz/module-procurement", async (orig) => ({
  ...(await orig<object>()),
  ...procurement,
}));

const store = {} as ObjectStore;
const customers = { createFromTerminal: vi.fn(() => "createCustomer") } as never;
const orders = {
  advance: vi.fn(() => "advance"),
  complete: vi.fn(() => "complete"),
  redeemQuote: vi.fn(() => "redeemQuote"),
} as never;

describe("createSyncPorts", () => {
  it("hands each signed command type to the sales function of the same name", () => {
    const ports = createSyncPorts(store, customers, orders);
    const tx = {} as never;
    const cmd = {} as never;
    for (const [type, fn] of [
      ["complete_sale", "completeSale"],
      ["complete_return", "completeReturn"],
      ["void_sale", "voidSale"],
      ["open_shift", "openShift"],
      ["close_shift", "closeShift"],
      ["open_drawer", "openDrawer"],
      ["cash_movement", "cashMovement"],
      ["record_override", "recordOverride"],
    ] as const) {
      const handler = ports.handlers[type] as unknown as (
        a: unknown,
        b: string,
        c: unknown,
      ) => unknown;
      expect(handler(tx, "tenant", cmd)).toBe(fn);
      expect(sales[fn]).toHaveBeenCalledWith(tx, salesPorts, "tenant", cmd);
    }
  });

  it("hands create_customer to the customers module's terminal entry", () => {
    const ports = createSyncPorts(store, customers, orders);
    const tx = {} as never;
    const cmd = {} as never;
    const handler = ports.handlers.create_customer as unknown as (
      a: unknown,
      b: string,
      c: unknown,
    ) => unknown;
    expect(handler(tx, "tenant", cmd)).toBe("createCustomer");
  });

  it("hands advance_order, complete_order and redeem_quote to the orders module's terminal entries", () => {
    const ports = createSyncPorts(store, customers, orders);
    const tx = {} as never;
    const cmd = {} as never;
    for (const [type, fn] of [
      ["advance_order", "advance"],
      ["complete_order", "complete"],
      ["redeem_quote", "redeemQuote"],
    ] as const) {
      const handler = ports.handlers[type] as unknown as (
        a: unknown,
        b: string,
        c: unknown,
      ) => unknown;
      expect(handler(tx, "tenant", cmd)).toBe(fn);
    }
  });

  it("hands count_scans to inventory with the count ports", () => {
    const ports = createSyncPorts(store, customers, orders);
    const tx = {} as never;
    const cmd = {} as never;
    const handler = ports.handlers.count_scans as unknown as (
      a: unknown,
      b: string,
      c: unknown,
    ) => unknown;
    expect(handler(tx, "terminal", cmd)).toBe("scanCount");
    expect(inventory.scanCountFromTerminal).toHaveBeenCalledWith(tx, countPorts, "terminal", cmd);
  });

  it("hands receive_transfer to procurement with the count checks and procurement's stock port", () => {
    const ports = createSyncPorts(store, customers, orders);
    const tx = {} as never;
    const cmd = {} as never;
    const handler = ports.handlers.receive_transfer as unknown as (
      a: unknown,
      b: string,
      c: unknown,
    ) => unknown;
    expect(handler(tx, "terminal", cmd)).toBe("receiveTransfer");
    expect(procurement.receiveTransferFromTerminal).toHaveBeenCalledWith(
      tx,
      receivePorts,
      "terminal",
      cmd,
    );
    // Same operator check and location lookup as count scans; only the stock and refs ports are added.
    expect(receivePorts).toStrictEqual({
      ...countPorts,
      stock: receivePorts.stock,
      refs: receivePorts.refs,
    });
  });

  it("looks up a location's branch with one tenant-scoped primary-key query", async () => {
    const query = vi.fn(() => Promise.resolve({ rows: [{ branch_id: "b1" }] }));
    expect(await countPorts.locationBranch({ query } as never, "tenant", "loc")).toBe("b1");
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(/from tenancy\.locations where tenant_id = \$1 and id = \$2/),
      ["tenant", "loc"],
    );
    const empty = vi.fn(() => Promise.resolve({ rows: [] }));
    expect(await countPorts.locationBranch({ query: empty } as never, "tenant", "loc")).toBeNull();
  });

  it("passes the store and the metric hook through, and omits an absent hook", () => {
    const onMetric = vi.fn();
    expect(createSyncPorts(store, customers, orders, onMetric).onMetric).toBe(onMetric);
    expect(createSyncPorts(store, customers, orders).store).toBe(store);
    expect("onMetric" in createSyncPorts(store, customers, orders)).toBe(false);
  });

  it("lists a branch's locations with one tenant-scoped query", async () => {
    const query = vi.fn(() => Promise.resolve({ rows: [{ id: "l1" }, { id: "l2" }] }));
    const ports = createSyncPorts(store, customers, orders);
    const ids = await ports.branchLocations({ query } as never, "tenant", "branch");
    expect(ids).toEqual(["l1", "l2"]);
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(/tenant_id = \$1 and branch_id = \$2/),
      ["tenant", "branch"],
    );
  });
});
