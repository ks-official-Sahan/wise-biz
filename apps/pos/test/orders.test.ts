import { uuidv7 } from "@wise-biz/ids";
import { TransportError } from "@wise-biz/sync";
import { describe, expect, it } from "vitest";

import {
  advanceOrder,
  afterStep,
  withPending,
  completeOrder,
  loadQueue,
  lookupQuote,
  nextAction,
  parseQueue,
} from "../src/features/orders/model/orders.ts";
import { commitSale } from "../src/features/tender/model/commit.ts";
import { cartSlice } from "../src/state/slices.ts";

import { ids, linesOf, setup } from "./support/pos-fixture.ts";

import type { QueueOrder } from "../src/features/orders/model/orders.ts";
import type { TenderEntry } from "../src/features/tender/model/tender.ts";

const fail = (status: number) => () => Promise.reject(new TransportError("x", { status }));
const row = (over: Partial<QueueOrder> = {}): QueueOrder => ({
  id: uuidv7(),
  no: "1001",
  status: "confirmed",
  fulfilment: "pickup",
  totalMinor: 1000,
  paidMinor: 1000,
  currency: "USD",
  lines: [{ name: "Green Tea", qty: "2" }],
  ...over,
});

describe("order next step", () => {
  it("walks confirmed -> picking -> packed -> ready, one step at a time", () => {
    expect(nextAction({ ...row(), status: "confirmed" })).toEqual({
      kind: "advance",
      to: "picking",
    });
    expect(nextAction({ ...row(), status: "picking" })).toEqual({ kind: "advance", to: "packed" });
    expect(nextAction({ ...row(), status: "packed" })).toEqual({ kind: "advance", to: "ready" });
  });
  it("completes a paid ready order by fulfilment, and never before it is paid", () => {
    const ready = { ...row(), status: "ready" };
    expect(nextAction({ ...ready, fulfilment: "pickup" })).toEqual({
      kind: "complete",
      outcome: "picked_up",
    });
    expect(nextAction({ ...ready, fulfilment: "delivery" })).toEqual({
      kind: "complete",
      outcome: "delivered",
    });
    expect(nextAction({ ...ready, paidMinor: 999 })).toEqual({ kind: "wait", reason: "unpaid" });
    expect(nextAction({ ...ready, paidMinor: 1500 })).toEqual({
      kind: "complete",
      outcome: "picked_up",
    });
  });
  it("offers nothing for closed or unknown statuses (including prototype names)", () => {
    for (const status of ["completed", "cancelled", "constructor", "__proto__"])
      expect(nextAction({ ...row(), status })).toEqual({ kind: "none" });
  });
});

describe("order queue", () => {
  it("keeps valid rows and drops malformed ones one by one", () => {
    const good = row();
    const parsed = parseQueue({
      items: [good, { id: "x" }, { ...good, id: uuidv7(), totalMinor: 1.5 }, { ...good, no: 7 }],
    });
    expect(parsed?.map((o) => o.no)).toEqual(["1001", "7"]);
  });
  it("reads the server's orderRef as the order number", () => {
    expect(parseQueue({ items: [{ ...row(), orderRef: "O-000042" }] })?.[0]?.no).toBe("O-000042");
  });
  it("is not a queue when the body is not a list", () => {
    expect(parseQueue({ items: "nope" })).toBeUndefined();
    expect(parseQueue(null)).toBeUndefined();
  });
  it("maps failures to reasons and never throws", async () => {
    expect(await loadQueue(undefined)).toEqual({ ok: false, reason: "offline" });
    expect(await loadQueue(fail(0))).toEqual({ ok: false, reason: "offline" });
    expect(await loadQueue(fail(403))).toEqual({ ok: false, reason: "forbidden" });
    expect(await loadQueue(fail(429))).toEqual({ ok: false, reason: "limited" });
    expect(await loadQueue(fail(500))).toEqual({ ok: false, reason: "error" });
    expect(await loadQueue(() => Promise.resolve({ body: {} }))).toEqual({
      ok: false,
      reason: "error",
    });
  });
  it("reads the branch queue path", async () => {
    const paths: string[] = [];
    const r = await loadQueue((p) => {
      paths.push(p);
      return Promise.resolve({ body: { items: [row()] } });
    });
    expect(r.ok && r.orders).toHaveLength(1);
    expect(paths).toEqual(["/v1/orders/terminal/queue"]);
  });
  it("moves an advanced row on and removes a completed one", () => {
    const a = row({ status: "confirmed" });
    const b = row({ status: "ready" });
    expect(afterStep([a, b], a.id, { kind: "advance", to: "picking" })[0]?.status).toBe("picking");
    expect(afterStep([a, b], b.id, { kind: "complete", outcome: "picked_up" })).toEqual([a]);
  });
});

describe("quote lookup by number", () => {
  const quote = {
    id: uuidv7(),
    no: "Q-7",
    currency: "USD",
    lines: [{ variantId: ids.tea, qty: 2, unitPriceMinor: 450, name: "Green Tea" }],
  };
  it("returns the quote lines with the quoted unit prices", async () => {
    const r = await lookupQuote(() => Promise.resolve({ body: quote }), "Q-7");
    expect(r).toEqual({
      ok: true,
      quote: { id: quote.id, currency: "USD", lines: quote.lines },
    });
  });
  it("maps 404 to not_found and the other failures to reasons", async () => {
    expect(await lookupQuote(fail(404), "Q-9")).toEqual({ ok: false, reason: "not_found" });
    expect(await lookupQuote(fail(0), "Q-9")).toEqual({ ok: false, reason: "offline" });
    expect(await lookupQuote(fail(429), "Q-9")).toEqual({ ok: false, reason: "limited" });
    expect(await lookupQuote(fail(500), "Q-9")).toEqual({ ok: false, reason: "error" });
    expect(await lookupQuote(undefined, "Q-9")).toEqual({ ok: false, reason: "offline" });
  });
  it("rejects a malformed number before any call, and encodes a valid one", async () => {
    const paths: string[] = [];
    const port = (p: string) => {
      paths.push(p);
      return Promise.resolve({ body: quote });
    };
    expect(await lookupQuote(port, "../etc")).toEqual({ ok: false, reason: "not_found" });
    expect(await lookupQuote(port, "  ")).toEqual({ ok: false, reason: "not_found" });
    expect(paths).toEqual([]);
    await lookupQuote(port, " Q-7 ");
    expect(paths).toEqual(["/v1/orders/terminal/quotes/by-no/Q-7"]);
  });
  it("treats a body without priced lines as an error", async () => {
    const bad = { ...quote, lines: [{ ...quote.lines[0], unitPriceMinor: -1 }] };
    expect(await lookupQuote(() => Promise.resolve({ body: bad }), "Q-7")).toEqual({
      ok: false,
      reason: "error",
    });
  });
});

describe("order commands", () => {
  it("queues advance_order and complete_order in the outbox, signed", async () => {
    const { db, outbox } = await setup();
    const orderId = uuidv7();
    const d = { transaction: outbox.transaction };
    await advanceOrder(d, { orderId, operatorId: ids.operator, to: "picking" });
    await completeOrder(d, { orderId, operatorId: ids.operator, outcome: "delivered" });
    const rows = await db.all<{ type: string; body: string }>(
      "SELECT type, body FROM device_outbox ORDER BY seq",
    );
    expect(rows.map((r) => r.type)).toEqual(["advance_order", "complete_order"]);
    const first = JSON.parse(rows[0]?.body ?? "{}") as Record<string, unknown>;
    expect(first).toMatchObject({ orderId, operatorId: ids.operator, to: "picking" });
    expect(first.meta).toBeDefined();
  });
  it("rejects a bad command and writes nothing", async () => {
    const { db, outbox } = await setup();
    const d = { transaction: outbox.transaction };
    await expect(
      advanceOrder(d, { orderId: uuidv7(), operatorId: "", to: "picking" }),
    ).rejects.toThrow();
    await expect(
      completeOrder(d, { orderId: uuidv7(), operatorId: ids.operator, outcome: "posted" as never }),
    ).rejects.toThrow();
    expect(await db.all("SELECT 1 FROM device_outbox")).toHaveLength(0);
  });
});

describe("queue with unsynced steps", () => {
  it("shows steps still in the outbox, so a reopened queue never offers them again", async () => {
    const { outbox } = await setup();
    const [a, b, c] = [uuidv7(), uuidv7(), uuidv7()];
    const row = (id: string, status: string): QueueOrder => ({
      id,
      no: id.slice(-4),
      status,
      fulfilment: "pickup",
      totalMinor: 500,
      paidMinor: 500,
      currency: "USD",
      lines: [],
    });
    const d = { transaction: outbox.transaction };
    await advanceOrder(d, { orderId: a, operatorId: ids.operator, to: "picking" });
    await advanceOrder(d, { orderId: a, operatorId: ids.operator, to: "packed" });
    await completeOrder(d, { orderId: b, operatorId: ids.operator, outcome: "picked_up" });
    const server = [row(a, "confirmed"), row(b, "ready"), row(c, "confirmed")];
    const shown = withPending(server, await outbox.allPending());
    expect(shown.map((o) => [o.id, o.status])).toEqual([
      [a, "packed"],
      [c, "confirmed"],
    ]);
  });
});

describe("quote on the sale", () => {
  const quote = (
    lines: { variantId: string; qty: number; unitPriceMinor: number; name: string }[],
  ) => ({
    id: uuidv7(),
    currency: "USD",
    lines,
  });

  it("puts the quoted prices on the cart and records the quote", async () => {
    const { model, store } = await setup();
    const q = quote([{ variantId: ids.tea, qty: 2, unitPriceMinor: 450, name: "Green Tea" }]);
    expect(await model.loadQuote(q)).toEqual({ type: "loaded", lines: 1 });
    const cart = store.getState().cart;
    expect(cart.quoteId).toBe(q.id);
    expect(linesOf(store)).toMatchObject([
      { variantId: ids.tea, qty: "2", priceOverrideMinor: 450, quoteId: q.id },
    ]);
    expect(model.pricing()?.totals.subtotalMinor).toBe(900);
  });

  it("refuses a second quote, another currency, an unknown product, and loads nothing then", async () => {
    const { model, store } = await setup();
    const q = quote([{ variantId: ids.tea, qty: 1, unitPriceMinor: 450, name: "Green Tea" }]);
    await model.loadQuote(q);
    expect(await model.loadQuote(quote([]))).toEqual({ type: "already_loaded" });

    const fresh = await setup();
    expect(await fresh.model.loadQuote({ ...quote([]), currency: "EUR" })).toEqual({
      type: "currency",
    });
    expect(await fresh.model.loadQuote(quote([]))).toEqual({ type: "empty" });
    const unknown = quote([
      { variantId: ids.tea, qty: 1, unitPriceMinor: 450, name: "Green Tea" },
      { variantId: uuidv7(), qty: 1, unitPriceMinor: 100, name: "Gone" },
    ]);
    expect(await fresh.model.loadQuote(unknown)).toEqual({
      type: "unknown_variant",
      name: "Gone",
    });
    expect(linesOf(fresh.store)).toHaveLength(0);
    expect(fresh.store.getState().cart.quoteId).toBeNull();
    expect(store.getState().cart.quoteId).toBe(q.id);
  });

  it("loads a quote once when tapped twice before the first load finishes", async () => {
    const { model, store } = await setup();
    const q = quote([{ variantId: ids.tea, qty: 2, unitPriceMinor: 450, name: "Green Tea" }]);
    const [a, b] = await Promise.all([model.loadQuote(q), model.loadQuote(q)]);
    expect([a, b]).toEqual([{ type: "loaded", lines: 1 }, { type: "already_loaded" }]);
    expect(linesOf(store)).toMatchObject([{ variantId: ids.tea, qty: "2" }]);
  });

  it("clears the quote with the cart", async () => {
    const { model, store } = await setup();
    await model.loadQuote(quote([{ variantId: ids.tea, qty: 1, unitPriceMinor: 450, name: "T" }]));
    await model.finish();
    expect(store.getState().cart.quoteId).toBeNull();
    expect(store.getState().cart.ids).toHaveLength(0);
  });

  it("keeps the quote through a park and resume", async () => {
    const { model, store } = await setup();
    const q = quote([{ variantId: ids.tea, qty: 1, unitPriceMinor: 450, name: "T" }]);
    await model.loadQuote(q);
    const parked = await model.park();
    expect(store.getState().cart.quoteId).toBeNull();
    expect(parked).toBeDefined();
    await model.resume(parked!);
    expect(store.getState().cart.quoteId).toBe(q.id);
  });
});

describe("redeeming a quote at tender", () => {
  it("queues redeem_quote right after complete_sale, in the same transaction", async () => {
    const { db, model, store, deps } = await setup();
    const q = {
      id: uuidv7(),
      currency: "USD",
      lines: [{ variantId: ids.tea, qty: 2, unitPriceMinor: 450, name: "Green Tea" }],
    };
    await model.loadQuote(q);
    const pricing = model.pricing()!;
    const tenders: TenderEntry[] = [
      { id: uuidv7(), kind: "cash", amountMinor: pricing.priced!.payableMinor },
    ];
    const sale = await commitSale(deps, {
      pricing,
      cart: linesOf(store),
      tenders,
      customerId: null,
      approvals: [],
      quoteId: store.getState().cart.quoteId,
    });
    // The first sale of the day also queues open_shift; the order that matters is complete_sale, then redeem_quote.
    const rows = (
      await db.all<{ type: string; body: string }>(
        "SELECT type, body FROM device_outbox ORDER BY seq",
      )
    ).filter((r) => r.type !== "open_shift");
    expect(rows.map((r) => r.type)).toEqual(["complete_sale", "redeem_quote"]);
    const redeem = JSON.parse(rows[1]?.body ?? "{}") as Record<string, unknown>;
    expect(redeem).toMatchObject({ quoteId: q.id, saleId: sale.saleId, operatorId: ids.operator });
    const complete = JSON.parse(rows[0]?.body ?? "{}") as {
      lines: { detail?: Record<string, unknown> }[];
    };
    expect(complete.lines[0]?.detail).toEqual({ quoteId: q.id });
  });

  it("redeems nothing once every quoted line has left the cart", async () => {
    const { db, model, store, deps } = await setup();
    const q = {
      id: uuidv7(),
      currency: "USD",
      lines: [{ variantId: ids.tea, qty: 2, unitPriceMinor: 450, name: "Green Tea" }],
    };
    await model.loadQuote(q);
    store.dispatch(cartSlice.actions.lineRemoved(linesOf(store)[0]!.id));
    await model.addVariant(ids.tea, "1");
    // The quote is released with its last line, so another quote can load into this sale.
    expect(store.getState().cart.quoteId).toBeNull();
    const pricing = model.pricing()!;
    await commitSale(deps, {
      pricing,
      cart: linesOf(store),
      tenders: [{ id: uuidv7(), kind: "cash", amountMinor: pricing.priced!.payableMinor }],
      customerId: null,
      approvals: [],
      quoteId: q.id, // a stale id from the caller must not redeem a quote the sale no longer holds
    });
    const types = (await db.all<{ type: string }>("SELECT type FROM device_outbox")).map(
      (r) => r.type,
    );
    expect(types).not.toContain("redeem_quote");
  });

  it("queues no redeem for an ordinary sale", async () => {
    const { db, model, store, deps } = await setup();
    await model.addVariant(ids.tea, "1");
    const pricing = model.pricing()!;
    await commitSale(deps, {
      pricing,
      cart: linesOf(store),
      tenders: [{ id: uuidv7(), kind: "cash", amountMinor: pricing.priced!.payableMinor }],
      customerId: null,
      approvals: [],
    });
    const types = await db.all<{ type: string }>("SELECT type FROM device_outbox ORDER BY seq");
    expect(types.map((r) => r.type).filter((t) => t !== "open_shift")).toEqual(["complete_sale"]);
  });
});
