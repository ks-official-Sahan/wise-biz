import { describe, expect, it } from "vitest";

import { ApiError, isRefusal } from "./api.ts";
import {
  buildAmount,
  buildPayLink,
  buildConvert,
  buildOrder,
  buildPayment,
  buildQuote,
  completeOutcome,
  orderActions,
  orderActionsFor,
  orderErrorText,
  orderQuery,
  orderTimeline,
  owedMinor,
  quoteActions,
  quoteActionsFor,
  quotePdfUrl,
  quoteQuery,
  settleKey,
} from "./orders.ts";

const ID = "0190a000-0000-7000-8000-000000000001";
const ID2 = "0190a000-0000-7000-8000-000000000002";
const ADDR = "0190a000-0000-7000-8000-0000000000ad";

const order = (
  status: Parameters<typeof orderActions>[0]["status"],
  paid = 0,
  total = 1000,
  refund = paid,
) => ({ status, paidMinor: paid, totalMinor: total, cancelRefundMinor: refund });

const ALL = new Set(["orders:read", "orders:write", "orders:fulfil", "orders:refund"]);
const WRITE_ONLY = new Set(["orders:read", "orders:write"]);

describe("order actions by status", () => {
  it("confirms only a pending order", () => {
    expect(orderActions(order("pending")).confirm).toBe(true);
    expect(orderActions(order("confirmed")).confirm).toBe(false);
  });

  it("advances one step on the happy path, never past ready", () => {
    expect(orderActions(order("pending")).advance).toBeNull();
    expect(orderActions(order("confirmed")).advance).toBe("picking");
    expect(orderActions(order("picking")).advance).toBe("packed");
    expect(orderActions(order("packed")).advance).toBe("ready");
    expect(orderActions(order("ready")).advance).toBeNull();
  });

  it("completes only a ready order, and cancels or pays only while open", () => {
    expect(orderActions(order("ready")).complete).toBe(true);
    expect(orderActions(order("packed")).complete).toBe(false);
    expect(orderActions(order("packed"))).toMatchObject({ cancel: true, pay: true });
    expect(orderActions(order("completed", 1000, 1000))).toEqual({
      confirm: false,
      advance: null,
      complete: false,
      cancel: false,
      pay: false,
      payLink: false,
    });
    expect(orderActions(order("cancelled")).cancel).toBe(false);
  });

  it("offers a payment only while money is still owed", () => {
    expect(orderActions(order("confirmed", 1000, 1000)).pay).toBe(false);
    expect(orderActions(order("confirmed", 400, 1000)).pay).toBe(true);
  });
});

describe("order actions by permission", () => {
  it("shows everything while permissions are unknown (the server still answers 404)", () => {
    expect(orderActionsFor(order("confirmed"), undefined)).toMatchObject({
      advance: "picking",
      cancel: true,
      pay: true,
    });
  });

  it("hides fulfilment actions from a writer without orders:fulfil", () => {
    const a = orderActionsFor(order("ready"), WRITE_ONLY);
    expect(a.complete).toBe(false);
    expect(orderActionsFor(order("confirmed"), WRITE_ONLY).advance).toBeNull();
    expect(orderActionsFor(order("pending"), WRITE_ONLY).confirm).toBe(true);
  });

  it("hides cancel from a holder of money when the caller cannot refund", () => {
    expect(orderActionsFor(order("confirmed", 0), WRITE_ONLY).cancel).toBe(true);
    expect(orderActionsFor(order("confirmed", 300), WRITE_ONLY).cancel).toBe(false);
    expect(orderActionsFor(order("confirmed", 300), ALL).cancel).toBe(true);
  });

  it("shows cancel without orders:refund when the layaway fee keeps everything paid", () => {
    expect(orderActionsFor(order("confirmed", 100, 1000, 0), WRITE_ONLY).cancel).toBe(true);
    expect(orderActionsFor(order("confirmed", 300, 1000, 200), WRITE_ONLY).cancel).toBe(false);
  });

  it("hides every write action from a read-only caller", () => {
    const a = orderActionsFor(order("pending"), new Set(["orders:read"]));
    expect(a).toEqual({
      confirm: false,
      advance: null,
      complete: false,
      cancel: false,
      pay: false,
      payLink: false,
    });
  });

  it("shows a pay link only to a caller who may write payments", () => {
    expect(orderActionsFor(order("confirmed"), WRITE_ONLY)).toMatchObject({
      pay: true,
      payLink: false,
    });
    const cashier = new Set([...WRITE_ONLY, "payments:write"]);
    expect(orderActionsFor(order("confirmed"), cashier).payLink).toBe(true);
    expect(orderActionsFor(order("confirmed", 1000, 1000), cashier).payLink).toBe(false);
  });
});

describe("timeline and small facts", () => {
  it("marks steps done, current or to do, in words", () => {
    expect(orderTimeline("picking").map((s) => s.state)).toEqual([
      "done",
      "done",
      "current",
      "todo",
      "todo",
      "todo",
    ]);
    expect(orderTimeline("cancelled")).toEqual([{ status: "cancelled", state: "current" }]);
  });

  it("maps pickup and delivery to their completion outcome", () => {
    expect(completeOutcome("pickup")).toBe("picked_up");
    expect(completeOutcome("delivery")).toBe("delivered");
  });

  it("owes what is left, never below zero", () => {
    expect(owedMinor({ totalMinor: 1000, paidMinor: 400 })).toBe(600);
    expect(owedMinor({ totalMinor: 1000, paidMinor: 1200 })).toBe(0);
  });
});

describe("quote actions", () => {
  it("follows the quote lifecycle", () => {
    expect(quoteActions({ status: "draft" })).toEqual({
      send: true,
      accept: false,
      cancel: true,
      convert: false,
    });
    expect(quoteActions({ status: "sent" })).toEqual({
      send: false,
      accept: true,
      cancel: true,
      convert: true,
    });
    expect(quoteActions({ status: "expired" })).toEqual({
      send: false,
      accept: false,
      cancel: false,
      convert: false,
    });
    expect(quoteActions({ status: "converted" }).convert).toBe(false);
  });

  it("hides quote writes without orders:write", () => {
    expect(quoteActionsFor({ status: "sent" }, new Set(["orders:read"])).convert).toBe(false);
    expect(quoteActionsFor({ status: "sent" }, WRITE_ONLY).convert).toBe(true);
  });
});

describe("payment amounts", () => {
  it("reads an amount as minor units and refuses zero, text and overpayment", () => {
    expect(buildAmount("12.50", "USD")).toEqual({ ok: true, minor: 1250 });
    expect(buildAmount("", "USD")).toMatchObject({ ok: false });
    expect(buildAmount("0", "USD")).toEqual({ ok: false, message: "Enter an amount above zero." });
    expect(buildAmount("abc", "USD").ok).toBe(false);
    expect(buildAmount("10.01", "USD", 1000)).toEqual({
      ok: false,
      message: "The most still owed is $10.00.",
    });
    expect(buildAmount("10.00", "USD", 1000)).toEqual({ ok: true, minor: 1000 });
  });

  it("leaves the pay link amount out for the full balance and keeps a part payment", () => {
    const id = "0190f0aa-0000-7000-8000-000000000001";
    expect(buildPayLink(id, "10.00", "USD", 1000)).toEqual({ ok: true, body: { orderId: id } });
    expect(buildPayLink(id, "4.00", "USD", 1000)).toEqual({
      ok: true,
      body: { orderId: id, amountMinor: 400 },
    });
    expect(buildPayLink(id, "10.01", "USD", 1000).ok).toBe(false);
  });

  it("builds a payment body and keeps it within what is owed", () => {
    const built = buildPayment(
      { kind: "deposit", amount: "5", method: "card", reference: " AUTH 1 " },
      "USD",
      1000,
    );
    expect(built).toEqual({
      ok: true,
      body: { kind: "deposit", amountMinor: 500, method: "card", reference: "AUTH 1" },
    });
    const over = buildPayment(
      { kind: "balance", amount: "11", method: "cash", reference: "" },
      "USD",
      1000,
    );
    expect(over.ok).toBe(false);
    expect(over.ok ? new Map() : over.errors.get("amount")).toMatch(/still owed/);
  });

  it("caps the reference at 80 characters", () => {
    const built = buildPayment(
      { kind: "balance", amount: "1", method: "cash", reference: "x".repeat(81) },
      "USD",
      1000,
    );
    expect(built.ok).toBe(false);
  });
});

const line = (key: string, variantId: string, qty: string) => ({ key, variantId, qty });

describe("quote request", () => {
  const form = {
    branchId: ID,
    locationId: ID,
    customerId: "",
    priceListId: ID,
    validUntil: "",
    notes: " hi ",
    lines: [line("a", ID, "2.5")],
  };

  it("builds lines as variant and quantity, with no customer and no date when blank", () => {
    expect(buildQuote(form)).toEqual({
      ok: true,
      body: {
        branchId: ID,
        locationId: ID,
        customerId: null,
        priceListId: ID,
        notes: "hi",
        lines: [{ variantId: ID, qty: "2.5" }],
      },
    });
  });

  it("validates the customer id, the date and duplicate products", () => {
    const bad = buildQuote({
      ...form,
      customerId: "nope",
      validUntil: "tomorrow",
      lines: [line("a", ID, "1"), line("b", ID, "0")],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.get("customerId")).toMatch(/customer/);
    expect(bad.errors.get("validUntil")).toBe("Pick a date.");
    expect(bad.errors.get("b.qty")).toMatch(/above zero/);
    expect(bad.errors.get("b.variantId")).toMatch(/already on a line/);
  });

  it("keeps a valid date and customer", () => {
    const built = buildQuote({ ...form, customerId: ID2.toUpperCase(), validUntil: "2026-12-31" });
    expect(built).toMatchObject({
      ok: true,
      body: { customerId: ID2, validUntil: "2026-12-31" },
    });
  });
});

const orderForm = {
  channel: "counter" as const,
  kind: "standard" as const,
  fulfilment: "pickup" as const,
  branchId: ID,
  locationId: ID,
  customerId: "",
  deliveryAddressId: "",
  priceListId: ID,
  notes: "",
  lines: [line("a", ID, "1")],
  depositAmount: "",
  depositMethod: "cash" as const,
  depositReference: "",
  instalments: "3",
};

describe("order request", () => {
  it("builds a standard order with no deposit or instalments", () => {
    const built = buildOrder(orderForm, "USD");
    expect(built).toEqual({
      ok: true,
      body: {
        channel: "counter",
        kind: "standard",
        fulfilment: "pickup",
        branchId: ID,
        locationId: ID,
        customerId: null,
        deliveryAddressId: null,
        priceListId: ID,
        notes: "",
        lines: [{ variantId: ID, qty: "1" }],
      },
    });
  });

  it("needs a customer and a deposit for a layaway, and the instalment count", () => {
    const bad = buildOrder(
      { ...orderForm, kind: "layaway", depositAmount: "", instalments: "0" },
      "USD",
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.get("customerId")).toBe("A layaway needs a customer.");
    expect(bad.errors.get("depositAmount")).toBe("Enter the amount received.");
    expect(bad.errors.get("instalments")).toMatch(/1 to 24/);
  });

  it("builds a layaway with its deposit in minor units", () => {
    const built = buildOrder(
      {
        ...orderForm,
        kind: "layaway",
        customerId: ID2,
        depositAmount: "20",
        depositMethod: "card",
        depositReference: "T-9",
        instalments: "4",
      },
      "USD",
    );
    expect(built).toMatchObject({
      ok: true,
      body: {
        kind: "layaway",
        customerId: ID2,
        deposit: { amountMinor: 2000, method: "card", reference: "T-9" },
        instalments: 4,
      },
    });
  });

  it("needs an address for delivery and drops it for pickup", () => {
    const noAddress = buildOrder({ ...orderForm, fulfilment: "delivery" }, "USD");
    expect(noAddress.ok).toBe(false);
    const pickup = buildOrder({ ...orderForm, deliveryAddressId: ADDR }, "USD");
    expect(pickup).toMatchObject({ ok: true, body: { deliveryAddressId: null } });
    const delivery = buildOrder(
      { ...orderForm, fulfilment: "delivery", deliveryAddressId: ADDR },
      "USD",
    );
    expect(delivery).toMatchObject({ ok: true, body: { deliveryAddressId: ADDR } });
  });

  it("refuses an order with no lines and a variant twice", () => {
    expect(buildOrder({ ...orderForm, lines: [] }, "USD")).toMatchObject({ ok: false });
    const twice = buildOrder(
      { ...orderForm, lines: [line("a", ID, "1"), line("b", ID, "2")] },
      "USD",
    );
    expect(twice.ok).toBe(false);
  });
});

describe("convert request", () => {
  it("keeps the address only for delivery", () => {
    expect(
      buildConvert({ channel: "phone", fulfilment: "pickup", deliveryAddressId: ADDR }),
    ).toEqual({
      ok: true,
      body: { channel: "phone", fulfilment: "pickup", deliveryAddressId: null },
    });
    expect(
      buildConvert({ channel: "counter", fulfilment: "delivery", deliveryAddressId: "" }).ok,
    ).toBe(false);
  });
});

describe("paging and links", () => {
  it("sends the status filter and the cursor, and omits both when unset", () => {
    expect(orderQuery("", null)).toBe("limit=50");
    expect(orderQuery("ready", ID)).toBe(`limit=50&status=ready&after=${ID}`);
    expect(quoteQuery("sent", null)).toBe("limit=50&status=sent");
  });

  it("opens the quote PDF through the same-origin API path", () => {
    expect(quotePdfUrl(ID)).toBe(`/v1/orders/quotes/${ID}/pdf`);
  });
});

describe("errors", () => {
  it("shows the API's own sentence for a 409 business rule", () => {
    const err = new ApiError({ status: 409, detail: "The order is not fully paid." });
    expect(orderErrorText(err, "fallback")).toBe("The order is not fully paid.");
  });

  it("says a 404 is not allowed or gone, never a 403", () => {
    const err = new ApiError({ status: 404, title: "Not found" });
    expect(orderErrorText(err, "fallback")).toBe("You may not do this, or it is already gone.");
  });

  it("falls back for unknown failures", () => {
    expect(orderErrorText("boom", "Try again.")).toBe("Try again.");
    expect(orderErrorText(new Error("network down"), "Try again.")).toBe("network down");
  });
});

describe("attempt keys after a failure", () => {
  it("rotates after a refusal the server did not apply", () => {
    let done = 0;
    settleKey({ done: () => (done += 1) }, new ApiError({ status: 409, detail: "x" }));
    expect(done).toBe(1);
  });

  it("sees a refusal wrapped by an action helper", () => {
    let done = 0;
    const wrapped = new Error("x", { cause: new ApiError({ status: 409, detail: "x" }) });
    settleKey({ done: () => (done += 1) }, wrapped);
    expect(done).toBe(1);
    expect(isRefusal(wrapped)).toBe(true);
    expect(isRefusal(new Error("x", { cause: new ApiError({ status: 502, detail: "x" }) }))).toBe(
      false,
    );
  });

  it("keeps the key after a lost answer, so a retry replays", () => {
    let done = 0;
    settleKey({ done: () => (done += 1) }, new ApiError({ status: 503, detail: "x" }));
    settleKey({ done: () => (done += 1) }, new TypeError("Failed to fetch"));
    expect(done).toBe(0);
  });
});
