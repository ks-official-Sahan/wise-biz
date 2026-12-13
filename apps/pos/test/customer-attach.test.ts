import { uuidv7 } from "@wise-biz/ids";
import { TransportError } from "@wise-biz/sync";
import { describe, expect, it } from "vitest";

import {
  attachFromScan,
  joinByPhone,
  lookupCustomer,
  quickCreate,
  recentCustomers,
  rememberCustomer,
} from "../src/features/customers/model/attach.ts";
import { cardCode } from "../src/features/loyalty/model/loyalty.ts";
import { resolveScan } from "../src/features/sell/model/scan.ts";
import { cartSlice } from "../src/state/slices.ts";

import { setup } from "./support/pos-fixture.ts";

const cid = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
const failing = (status: number) => () => Promise.reject(new TransportError("x", { status }));

describe("lookupCustomer", () => {
  it("returns id and name only", async () => {
    const calls: unknown[] = [];
    const port = (b: unknown) => {
      calls.push(b);
      return Promise.resolve({
        body: { id: cid, displayName: "Test Customer", group: null, createdAt: "t" },
      });
    };
    expect(await lookupCustomer(port, { phone: "+10000000000" })).toEqual({
      ok: true,
      customer: { id: cid, displayName: "Test Customer" },
    });
    expect(calls).toEqual([{ phone: "+10000000000" }]);
  });
  it("fails soft", async () => {
    const q = { phone: "+10000000000" };
    expect(await lookupCustomer(undefined, q)).toEqual({ ok: false, reason: "offline" });
    expect(await lookupCustomer(failing(0), q)).toEqual({ ok: false, reason: "offline" });
    expect(await lookupCustomer(failing(404), q)).toEqual({ ok: false, reason: "not_found" });
    expect(await lookupCustomer(failing(429), q)).toEqual({ ok: false, reason: "limited" });
    expect(await lookupCustomer(failing(500), q)).toEqual({ ok: false, reason: "error" });
    expect(await lookupCustomer(() => Promise.resolve({ body: {} }), q)).toEqual({
      ok: false,
      reason: "error",
    });
  });
  it("needs exactly one of phone or email", async () => {
    const port = () => Promise.reject(new Error("must not call"));
    expect(await lookupCustomer(port, {})).toEqual({ ok: false, reason: "error" });
    expect(await lookupCustomer(port, { phone: "1", email: "a@example.test" })).toEqual({
      ok: false,
      reason: "error",
    });
  });
});

describe("recent customers", () => {
  it("dedupes, moves to front, caps at 20, stores no contact data", async () => {
    const { db } = await setup();
    expect(await recentCustomers(db)).toEqual([]);
    await rememberCustomer(db, { id: cid, displayName: "A" });
    await rememberCustomer(db, { id: uuidv7(), displayName: "B" });
    await rememberCustomer(db, { id: cid, displayName: "A2" });
    const r = await recentCustomers(db);
    expect(r.map((c) => c.displayName)).toEqual(["A2", "B"]);
    for (let i = 0; i < 25; i++)
      await rememberCustomer(db, { id: uuidv7(), displayName: `C${String(i)}` });
    const full = await recentCustomers(db);
    expect(full).toHaveLength(20);
    expect(full[0]?.displayName).toBe("C24");
    const raw = await db.get<{ value: string }>(
      "SELECT value FROM kv WHERE key LIKE 'pos.recent%'",
    );
    expect(Object.keys((JSON.parse(raw?.value ?? "[]") as object[])[0] ?? {}).sort()).toEqual([
      "displayName",
      "id",
    ]);
  });
  it("survives corrupt stored data", async () => {
    const { db } = await setup();
    await db.run("INSERT INTO kv (key, value) VALUES ('pos.recent_customers', 'nope')");
    expect(await recentCustomers(db)).toEqual([]);
  });
});

describe("quickCreate", () => {
  it("queues create_customer once, signed, and records a recent", async () => {
    const { db, outbox, deps } = await setup();
    const c = await quickCreate(
      { transaction: outbox.transaction, newId: deps.newId },
      { displayName: "  Test Customer ", phone: "+10000000000" },
    );
    expect(c.displayName).toBe("Test Customer");
    const rows = await db.all<{ type: string; body: string }>(
      "SELECT type, body FROM device_outbox",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe("create_customer");
    const body = JSON.parse(rows[0]?.body ?? "{}") as Record<string, unknown> & { meta?: unknown };
    expect(body).toMatchObject({ customerId: c.id, displayName: "Test Customer" });
    expect(body.meta).toBeDefined();
    expect(await recentCustomers(db)).toEqual([{ id: c.id, displayName: "Test Customer" }]);
  });
  it("rejects bad input and writes nothing", async () => {
    const { db, outbox, deps } = await setup();
    const d = { transaction: outbox.transaction, newId: deps.newId };
    await expect(quickCreate(d, { displayName: " " })).rejects.toThrow();
    await expect(quickCreate(d, { displayName: "T", email: "not-an-email" })).rejects.toThrow();
    expect(await db.all("SELECT 1 FROM device_outbox")).toHaveLength(0);
    expect(await recentCustomers(db)).toEqual([]);
  });
  it("queues before a sale that names the customer (outbox order)", async () => {
    const { db, outbox, deps } = await setup();
    const c = await quickCreate(
      { transaction: outbox.transaction, newId: deps.newId },
      { displayName: "Test Customer" },
    );
    await outbox.transaction((tx) => tx.enqueue("complete_sale", { customerId: c.id }));
    const rows = await db.all<{ type: string }>("SELECT type FROM device_outbox ORDER BY seq");
    expect(rows.map((r) => r.type)).toEqual(["create_customer", "complete_sale"]);
  });
});

describe("scan attach", () => {
  it("attachFromScan reads a card code only", () => {
    expect(attachFromScan(cardCode(cid))).toBe(cid);
    expect(attachFromScan("4006381333931")).toBeUndefined();
  });
  it("resolveScan routes a card code to a customer, not a product", () => {
    const r = resolveScan(`${cardCode(cid)}\r\n`, { variantForBarcode: () => "v" });
    expect(r).toEqual({ type: "customer", customerId: cid });
  });
  it("model.scan sets the cart customer with no product lookup", async () => {
    const { model, store } = await setup();
    expect(await model.scan(cardCode(cid))).toEqual({ type: "customer", customerId: cid });
    expect(store.getState().cart.customerId).toBe(cid);
    store.dispatch(cartSlice.actions.customerSet(null));
    expect(store.getState().cart.customerId).toBeNull();
  });
});

describe("joinByPhone (ADR 0037)", () => {
  const found = { id: cid, displayName: "Ann" };
  it("uses the customer found online and creates no one", async () => {
    const created: unknown[] = [];
    const c = await joinByPhone(
      {
        lookup: () => Promise.resolve({ ok: true, customer: found }),
        quickCreate: (i) => {
          created.push(i);
          return Promise.resolve(found);
        },
      },
      "+10000000000",
    );
    expect(c).toEqual(found);
    expect(created).toHaveLength(0);
  });

  it("joins a new loyalty member when not found or offline, named without the number", async () => {
    for (const reason of ["not_found", "offline"] as const) {
      const created: { displayName: string; phone?: string }[] = [];
      await joinByPhone(
        {
          lookup: () => Promise.resolve({ ok: false, reason }),
          quickCreate: (i) => {
            created.push(i);
            return Promise.resolve({ id: cid, displayName: i.displayName });
          },
        },
        "+10000000000",
      );
      expect(created).toEqual([{ displayName: "Loyalty member", phone: "+10000000000" }]);
    }
  });

  it("gives up on a slow, limited or failed lookup without joining anyone", async () => {
    const created: unknown[] = [];
    const quick = (i: { displayName: string }) => {
      created.push(i);
      return Promise.resolve({ id: cid, displayName: i.displayName });
    };
    const never = { lookup: () => new Promise<never>(() => undefined), quickCreate: quick };
    await expect(joinByPhone(never, "+10000000000", 10)).rejects.toThrow("error");
    for (const reason of ["limited", "error"] as const)
      await expect(
        joinByPhone(
          { lookup: () => Promise.resolve({ ok: false, reason }), quickCreate: quick },
          "+1",
        ),
      ).rejects.toThrow(reason);
    expect(created).toHaveLength(0);
  });
});
