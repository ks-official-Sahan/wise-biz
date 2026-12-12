/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any, @typescript-eslint/restrict-template-expressions, @typescript-eslint/restrict-plus-operands -- HTTP bodies are read as loose JSON; the expect() calls are the typed part. */
import { withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listMessages } from "../src/application/messages.ts";
import { runCustomerMessages, runOrderExpirySweep } from "../src/index.ts";

import {
  ADDRESS,
  appFor,
  balance,
  posSale,
  BRANCH,
  call,
  CUSTOMER,
  docs,
  gatewayRefundsFake,
  harness,
  inventory,
  line,
  LOC,
  orderBody,
  PRICE_LIST,
  prices,
  seedStock,
  T1,
  T2,
  USER,
  VARIANT_A,
  VARIANT_B,
} from "./helpers.ts";

import type { Harness } from "./helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h.close();
});

const owner = (t = T1) => appFor(h, t, "owner");
const quoteBody = (over: Record<string, unknown> = {}) => ({
  branchId: BRANCH,
  locationId: LOC,
  customerId: CUSTOMER,
  priceListId: PRICE_LIST,
  lines: [line(VARIANT_A, "2"), line(VARIANT_B, "4")],
  ...over,
});
const none = {};

describe("settings", () => {
  it("serves defaults until saved, then the saved values", async () => {
    const app = owner(T2);
    const defaults = {
      quoteValidDays: 14,
      reservationTtlMinutes: 60,
      layawayMinDepositBps: 2000,
      layawayCancelFeeBps: 1000,
      layawayMaxDays: 90,
    };
    expect((await call(app, "GET", "/settings")).body).toEqual({ ...defaults, version: 0 });
    const next = { ...defaults, quoteValidDays: 7, layawayMaxDays: 30 };
    const v0 = { "if-match": "0" };
    expect((await call(app, "PUT", "/settings", next)).status).toBe(422);
    const saved = await call(app, "PUT", "/settings", next, v0);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ ...next, version: 1 });
    expect((await call(app, "GET", "/settings")).body).toEqual({ ...next, version: 1 });
    // A second editor still on the defaults loses; nothing is overwritten.
    expect((await call(app, "PUT", "/settings", defaults, v0)).status).toBe(412);
    const again = await call(
      app,
      "PUT",
      "/settings",
      { ...next, quoteValidDays: 9 },
      {
        "if-match": '"1"',
      },
    );
    expect(again.body).toMatchObject({ quoteValidDays: 9, version: 2 });
    expect((await call(app, "PUT", "/settings", next, { "if-match": "1" })).status).toBe(412);
    expect(
      (await call(app, "PUT", "/settings", { ...next, layawayMinDepositBps: 10_001 }, v0)).status,
    ).toBe(422);
  });
});

describe("quotes", () => {
  it("numbers gaplessly, freezes prices, converts once, and refuses after expiry", async () => {
    const app = owner();
    const q = await call(app, "POST", "/quotes", quoteBody());
    expect(q.status).toBe(201);
    expect(q.body.quoteRef).toBe("Q-000001");
    // 2 x 1000 + 4 x 250 = 3000, 10 % tax = 300.
    expect(q.body.totalMinor).toBe(3300);
    expect(q.body.taxMinor).toBe(300);
    expect(q.body.lines[0]).toMatchObject({ unitPriceMinor: 1000, totalMinor: 2200 });
    expect((await call(app, "POST", "/quotes", quoteBody())).body.quoteRef).toBe("Q-000002");

    // The price moves after the quote: the quote and its order keep the frozen price.
    prices.set(VARIANT_A, 5000);
    expect((await call(app, "GET", `/quotes/${q.body.id}`)).body.lines[0].unitPriceMinor).toBe(
      1000,
    );
    expect((await call(app, "POST", `/quotes/${q.body.id}/convert`, none)).status).toBe(409); // draft
    expect((await call(app, "POST", `/quotes/${q.body.id}/send`, none)).body.status).toBe("sent");
    const conv = await call(app, "POST", `/quotes/${q.body.id}/convert`, { channel: "phone" });
    prices.set(VARIANT_A, 1000);
    expect(conv.status).toBe(201);
    expect(conv.body).toMatchObject({
      orderRef: "O-000001",
      status: "pending",
      channel: "phone",
      totalMinor: 3300,
      quoteId: q.body.id,
    });
    expect(conv.body.lines[0].unitPriceMinor).toBe(1000);
    const after = await call(app, "GET", `/quotes/${q.body.id}`);
    expect(after.body).toMatchObject({ status: "converted", convertedOrderId: conv.body.id });
    expect((await call(app, "POST", `/quotes/${q.body.id}/convert`, none)).status).toBe(409);

    const old = await call(app, "POST", "/quotes", quoteBody());
    await call(app, "POST", `/quotes/${old.body.id}/send`, none);
    await h.admin.query("update orders.quotes set valid_until = '2020-01-01' where id = $1", [
      old.body.id,
    ]);
    expect((await call(app, "GET", `/quotes/${old.body.id}`)).body.status).toBe("expired");
    expect((await call(app, "POST", `/quotes/${old.body.id}/convert`, none)).status).toBe(409);
    expect(
      (await call(app, "POST", "/quotes", quoteBody({ validUntil: "2020-01-01" }))).status,
    ).toBe(422);
  });

  it("patches lines and notes with If-Match: 422 missing, 412 stale, re-prices", async () => {
    const app = owner();
    const q = await call(app, "POST", "/quotes", quoteBody());
    const patch = (version: string | undefined, b: unknown) =>
      call(
        app,
        "PATCH",
        `/quotes/${q.body.id}`,
        b,
        version === undefined ? {} : { "if-match": version },
      );
    expect((await patch(undefined, { notes: "x" })).status).toBe(422);
    expect((await patch('"9"', { notes: "x" })).status).toBe(412);
    prices.set(VARIANT_B, 300);
    const ok = await patch('"1"', { notes: "rush", lines: [line(VARIANT_B, "10")] });
    prices.set(VARIANT_B, 250);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ notes: "rush", version: 2, totalMinor: 3300 });
    expect(ok.body.lines).toHaveLength(1);
    expect((await patch('"1"', { notes: "again" })).status).toBe(412);
    await call(app, "POST", `/quotes/${q.body.id}/send`, none);
    expect((await patch('"3"', { notes: "late" })).status).toBe(409);
    expect((await call(app, "POST", `/quotes/${q.body.id}/cancel`, none)).body.status).toBe(
      "cancelled",
    );
  });

  it("lists newest first with a keyset cursor, optionally by status", async () => {
    const app = owner();
    const p1 = await call(app, "GET", "/quotes?limit=2");
    expect(p1.body.items).toHaveLength(2);
    const p2 = await call(app, "GET", `/quotes?limit=2&after=${p1.body.nextCursor}`);
    expect(p2.body.items[0].id).not.toBe(p1.body.items[1].id);
    expect(p1.body.items[0].id > p1.body.items[1].id).toBe(true);
    const sent = await call(app, "GET", "/quotes?status=cancelled");
    expect(sent.body.items.every((x: any) => x.status === "cancelled")).toBe(true);
  });
});

describe("orders", () => {
  it("confirms (reserve), pays, advances, completes (stock out), and refuses early completion", async () => {
    await seedStock(h, T1, VARIANT_A, "10");
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody());
    expect(o.status).toBe(201);
    expect(o.body).toMatchObject({
      status: "pending",
      totalMinor: 2200,
      paidMinor: 0,
      kind: "standard",
    });
    expect(await balance(h, T1, VARIANT_A)).toEqual({ qty: 10, reserved: 0 });

    expect((await call(app, "POST", `/orders/${o.body.id}/confirm`, none)).body.status).toBe(
      "confirmed",
    );
    expect(await balance(h, T1, VARIANT_A)).toEqual({ qty: 10, reserved: 2 });
    expect((await call(app, "POST", `/orders/${o.body.id}/confirm`, none)).status).toBe(409);

    const id = o.body.id;
    expect((await call(app, "POST", `/orders/${id}/advance`, { to: "packed" })).status).toBe(409);
    for (const to of ["picking", "packed", "ready"]) {
      expect((await call(app, "POST", `/orders/${id}/advance`, { to })).body.status).toBe(to);
    }
    expect(
      (await call(app, "POST", `/orders/${id}/complete`, { outcome: "picked_up" })).status,
    ).toBe(409); // unpaid
    const pay = await call(app, "POST", `/orders/${id}/payments`, {
      kind: "balance",
      amountMinor: 2200,
      method: "cash",
    });
    expect(pay.status).toBe(201);
    expect(pay.body).toMatchObject({ paidMinor: 2200 });
    expect(
      (await call(app, "POST", `/orders/${id}/complete`, { outcome: "delivered" })).status,
    ).toBe(422);
    const done = await call(app, "POST", `/orders/${id}/complete`, { outcome: "picked_up" });
    expect(done.body).toMatchObject({ status: "completed", outcome: "picked_up" });
    expect(await balance(h, T1, VARIANT_A)).toEqual({ qty: 8, reserved: 0 });
    expect((await call(app, "POST", `/orders/${id}/cancel`, none)).status).toBe(409);

    const events = await h.admin.query<{ type: string }>(
      "select type from infra.outbox where tenant_id = $1 and type like 'orders.%' and payload->>'subject' = $2",
      [T1, `order/${id}`],
    );
    expect(events.rows.map((r) => r.type)).toEqual(
      expect.arrayContaining([
        "orders.order.created",
        "orders.order.status_changed",
        "orders.order.completed",
        "orders.payment.recorded",
      ]),
    );
    const audit = await h.admin.query(
      "select 1 from audit.audit_log where tenant_id = $1 and entity_id = $2",
      [T1, id],
    );
    expect(audit.rowCount).toBeGreaterThanOrEqual(6);
  });

  it("confirm without stock is 409 and leaves the order pending with nothing held", async () => {
    await seedStock(h, T1, VARIANT_B, "1");
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody({ lines: [line(VARIANT_B, "3")] }));
    expect((await call(app, "POST", `/orders/${o.body.id}/confirm`, none)).status).toBe(409);
    expect((await call(app, "GET", `/orders/${o.body.id}`)).body.status).toBe("pending");
    expect(await balance(h, T1, VARIANT_B)).toEqual({ qty: 1, reserved: 0 });
  });

  // Acceptance (P2-06): online orders racing for the last units never hold more than is on hand, while POS sales
  // (the offline-first hot path, never blocked by holds) keep going; cancelling releases every hold.
  it("concurrent confirms never over-reserve while POS sales continue; cancels release stock", async () => {
    const V = VARIANT_B;
    const start = await balance(h, T1, V);
    await seedStock(h, T1, V, "5");
    const app = owner();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const o = await call(app, "POST", "/orders", orderBody({ lines: [line(V, "2")] }));
      ids.push(o.body.id as string);
    }
    const before = await balance(h, T1, V);
    const results = await Promise.all([
      ...ids.map((id) => call(app, "POST", `/orders/${id}/confirm`, none).then((r) => r.status)),
      posSale(h, T1, V, "1").then(() => "sale"),
      posSale(h, T1, V, "1").then(() => "sale"),
    ]);
    expect(results.filter((r) => r === "sale")).toHaveLength(2);
    const confirmed = ids.filter((_, i) => results[i] === 200);
    expect(results.slice(0, ids.length).every((r) => r === 200 || r === 409)).toBe(true);
    const after = await balance(h, T1, V);
    expect(after.qty).toBe(before.qty - 2);
    expect(after.reserved - before.reserved).toBe(2 * confirmed.length);
    // 5 on hand: at most two orders of 2 can ever be held, whatever order the sales landed in.
    expect(confirmed.length).toBeGreaterThanOrEqual(1);
    expect(confirmed.length).toBeLessThanOrEqual(2);
    for (const id of confirmed)
      expect((await call(app, "POST", `/orders/${id}/cancel`, none)).status).toBe(200);
    expect(await balance(h, T1, V)).toEqual({ qty: start.qty + 3, reserved: start.reserved });
  });

  it("cancel releases the hold and refunds what was paid", async () => {
    await seedStock(h, T1, VARIANT_A, "5");
    const before = await balance(h, T1, VARIANT_A);
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody());
    await call(app, "POST", `/orders/${o.body.id}/confirm`, none);
    await call(app, "POST", `/orders/${o.body.id}/payments`, {
      kind: "deposit",
      amountMinor: 500,
      method: "card",
      reference: "r-1",
    });
    expect((await balance(h, T1, VARIANT_A)).reserved).toBe(before.reserved + 2);
    // A clerk lacks orders:refund, so cancelling an order that holds money is 404 and nothing changes.
    const clerk = appFor(h, T1, "clerk");
    expect((await call(clerk, "POST", `/orders/${o.body.id}/cancel`, none)).status).toBe(404);
    expect((await call(app, "GET", `/orders/${o.body.id}`)).body.status).toBe("confirmed");
    const c = await call(app, "POST", `/orders/${o.body.id}/cancel`, none);
    expect(c.body).toMatchObject({ status: "cancelled", paidMinor: 0 });
    expect(c.body.payments.map((p: any) => [p.kind, p.amountMinor])).toEqual([
      ["deposit", 500],
      ["refund", -500],
    ]);
    expect(await balance(h, T1, VARIANT_A)).toEqual(before);
  });

  it("cancel sends online captures back through the gateway and records the rest for staff", async () => {
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody());
    await call(app, "POST", `/orders/${o.body.id}/confirm`, none);
    await call(app, "POST", `/orders/${o.body.id}/payments`, {
      kind: "deposit",
      amountMinor: 1000,
      method: "card",
      reference: "r-1",
    });
    gatewayRefundsFake.calls.length = 0;
    gatewayRefundsFake.next = { card: 600, transfer: 300 };
    const c = await call(app, "POST", `/orders/${o.body.id}/cancel`, none);
    expect(c.body).toMatchObject({ status: "cancelled", paidMinor: 0 });
    expect(gatewayRefundsFake.calls).toEqual([
      { tenantId: T1, userId: USER, orderId: o.body.id, currency: "USD", amountMinor: 1000 },
    ]);
    expect(c.body.payments.map((p: any) => [p.kind, p.method, p.amountMinor, p.reference])).toEqual(
      [
        ["deposit", "card", 1000, "r-1"],
        ["refund", "card", -600, "gateway"],
        ["refund", "transfer", -300, "gateway"],
        ["refund", "other", -100, ""],
      ],
    );
    const ev = await h.admin.query<{ paid: string }>(
      `select payload->'data'->>'paidMinor' as paid from infra.outbox
        where tenant_id = $1 and payload->>'subject' = $2 and type = 'orders.payment.recorded' order by id`,
      [T1, `order/${o.body.id}`],
    );
    expect(ev.rows.map((r) => Number(r.paid))).toEqual([1000, 400, 100, 0]);
  });

  it("refuses overpayment, payments on closed orders, and keeps payments insert-only", async () => {
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody());
    const pay = (amountMinor: number) =>
      call(app, "POST", `/orders/${o.body.id}/payments`, {
        kind: "installment",
        amountMinor,
        method: "transfer",
      });
    expect((await pay(2201)).status).toBe(409);
    expect((await pay(2000)).status).toBe(201);
    expect((await pay(201)).status).toBe(409);
    expect((await pay(200)).body.paidMinor).toBe(2200);
    await expect(h.pool.query("select 1")).resolves.toBeDefined();
    const err = await import("@wise-biz/db").then(({ withTenantTx }) =>
      withTenantTx(h.pool, { tenantId: T1, requestId: "g" }, (tx) =>
        tx.query("update orders.payments set amount_minor = 1 where order_id = $1", [o.body.id]),
      ).catch((e: unknown) => e),
    );
    expect((err as { code?: string }).code).toBe("42501");
  });

  it("validates input: delivery needs an address, unknown branch, unpriced variant", async () => {
    const app = owner();
    expect((await call(app, "POST", "/orders", orderBody({ fulfilment: "delivery" }))).status).toBe(
      422,
    );
    const d = await call(
      app,
      "POST",
      "/orders",
      orderBody({ fulfilment: "delivery", deliveryAddressId: ADDRESS }),
    );
    expect(d.body.deliveryAddressId).toBe(ADDRESS);
    expect((await call(app, "POST", "/orders", orderBody({ branchId: uuidv7() }))).status).toBe(
      422,
    );
    expect(
      (await call(app, "POST", "/orders", orderBody({ lines: [line(uuidv7())] }))).status,
    ).toBe(422);
  });

  it("lists by status and channel with a keyset cursor", async () => {
    const app = owner();
    for (const channel of ["phone", "storefront"])
      await call(app, "POST", "/orders", orderBody({ channel }));
    const all = await call(app, "GET", "/orders?limit=100");
    const ids: string[] = all.body.items.map((x: any) => x.id);
    expect([...ids].sort().reverse()).toEqual(ids);
    const p1 = await call(app, "GET", "/orders?limit=2");
    const p2 = await call(app, "GET", `/orders?limit=2&after=${p1.body.nextCursor}`);
    expect(p2.body.items[0].id).toBe(ids[2]);
    const phone = await call(app, "GET", "/orders?channel=phone&status=pending");
    expect(phone.body.items.length).toBeGreaterThan(0);
    expect(
      phone.body.items.every((x: any) => x.channel === "phone" && x.status === "pending"),
    ).toBe(true);
  });

  it("uses an index for the list query (no seq scan with data)", async () => {
    const t = uuidv7();
    await h.admin.query(
      `insert into orders.orders (tenant_id, id, order_no, channel, kind, fulfilment, status, branch_id, location_id,
         price_list_id, currency, total_minor, created_by)
       select $1, gen_random_uuid(), g, (array['counter','phone','storefront'])[1 + g % 3], 'standard', 'pickup',
         (array['pending','confirmed','completed','cancelled'])[1 + g % 4], $2, $3, $4, 'USD', 100, $5
         from generate_series(1, 4000) g`,
      [t, BRANCH, LOC, PRICE_LIST, uuidv7()],
    );
    await h.admin.query("analyze orders.orders");
    const plan = async (sql: string) =>
      (
        await h.admin.query<{ "QUERY PLAN": string }>(`explain ${sql}`, [
          t,
          uuidv7().replace(/^.{8}/, "ffffffff"),
        ])
      ).rows
        .map((r) => r["QUERY PLAN"])
        .join("\n");
    const base = "select id from orders.orders where tenant_id = $1";
    for (const sql of [
      `${base} and status = 'confirmed' and id < $2 order by id desc limit 51`,
      `${base} and channel = 'phone' and id < $2 order by id desc limit 51`,
      `${base} and id < $2 order by id desc limit 51`,
    ]) {
      const p = await plan(sql);
      expect(p, p).not.toContain("Seq Scan on orders");
    }
  });
});

describe("layaway", () => {
  const layaway = (over: Record<string, unknown> = {}) =>
    orderBody({
      kind: "layaway",
      customerId: CUSTOMER,
      lines: [line(VARIANT_A, "5")], // 5000 + 500 tax = 5500
      deposit: { amountMinor: 1100, method: "cash" },
      instalments: 3,
      ...over,
    });

  it("needs the minimum deposit, holds stock, builds a schedule that sums to the balance", async () => {
    await seedStock(h, T1, VARIANT_A, "20");
    const app = owner();
    expect(
      (
        await call(
          app,
          "POST",
          "/orders",
          layaway({ deposit: { amountMinor: 1099, method: "cash" } }),
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await call(
          app,
          "POST",
          "/orders",
          layaway({ deposit: { amountMinor: 5501, method: "cash" } }),
        )
      ).status,
    ).toBe(409);
    expect((await call(app, "POST", "/orders", layaway({ deposit: undefined }))).status).toBe(422);
    const before = await balance(h, T1, VARIANT_A);
    const r = await call(app, "POST", "/orders", layaway());
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      kind: "layaway",
      status: "confirmed",
      totalMinor: 5500,
      paidMinor: 1100,
      holdExpiresAt: null,
    });
    expect(r.body.schedule.reduce((a: number, s: any) => a + s.amountMinor, 0)).toBe(4400);
    expect(r.body.schedule.map((s: any) => s.amountMinor)).toEqual([1466, 1466, 1468]);
    expect((await balance(h, T1, VARIANT_A)).reserved).toBe(before.reserved + 5);
  });

  it("cancel refunds paid minus the fee (10 % of the total), recorded as a refund row", async () => {
    await seedStock(h, T1, VARIANT_A, "20");
    const app = owner();
    const r = await call(app, "POST", "/orders", layaway());
    await call(app, "POST", `/orders/${r.body.id}/payments`, {
      kind: "installment",
      amountMinor: 1466,
      method: "cash",
    });
    // The view says what a cancel would refund, so the console knows when it needs orders:refund.
    expect((await call(app, "GET", `/orders/${r.body.id}`)).body.cancelRefundMinor).toBe(2016);
    const before = await balance(h, T1, VARIANT_A);
    const c = await call(app, "POST", `/orders/${r.body.id}/cancel`, none);
    // paid 2566, fee 550 -> refund 2016, kept 550.
    expect(c.body.cancelRefundMinor).toBe(0);
    expect(c.body.status).toBe("cancelled");
    expect(c.body.payments.at(-1)).toMatchObject({ kind: "refund", amountMinor: -2016 });
    expect(c.body.paidMinor).toBe(550);
    expect((await balance(h, T1, VARIANT_A)).reserved).toBe(before.reserved - 5);
  });
});

describe("tenancy and permissions", () => {
  it("another tenant sees 404, and a read-only role cannot write", async () => {
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody());
    const q = await call(app, "POST", "/quotes", quoteBody());
    const other = owner(T2);
    expect((await call(other, "GET", `/orders/${o.body.id}`)).status).toBe(404);
    expect((await call(other, "POST", `/orders/${o.body.id}/confirm`, none)).status).toBe(404);
    expect((await call(other, "GET", `/quotes/${q.body.id}`)).status).toBe(404);
    expect(
      (await call(other, "GET", "/orders")).body.items.some((x: any) => x.id === o.body.id),
    ).toBe(false);
    const reader = appFor(h, T1, "reader");
    expect((await call(reader, "GET", `/orders/${o.body.id}`)).status).toBe(200);
    expect((await call(reader, "POST", "/orders", orderBody())).status).toBe(404);
    expect(
      (
        await call(appFor(h, T1, "clerk"), "POST", `/orders/${o.body.id}/payments`, {
          kind: "deposit",
          amountMinor: 1,
          method: "cash",
        })
      ).status,
    ).toBe(201);
    expect((await call(appFor(h, T1, "nobody"), "GET", "/orders")).status).toBe(404);
  });

  it("replaying an idempotency key returns the first response without a second order", async () => {
    const app = owner();
    const body = orderBody();
    const key = { "idempotency-key": `same-${uuidv7()}` };
    const a = await call(app, "POST", "/orders", body, key);
    const b = await call(app, "POST", "/orders", body, key);
    expect(b.body.id).toBe(a.body.id);
  });
});

describe("expiry sweep", () => {
  it("cancels unpaid expired storefront holds and expires old quotes, idempotently", async () => {
    await seedStock(h, T1, VARIANT_A, "10");
    const app = owner();
    const mk = async () => {
      const o = await call(app, "POST", "/orders", orderBody({ channel: "storefront" }));
      const c = await call(app, "POST", `/orders/${o.body.id}/confirm`, none);
      return c.body;
    };
    const unpaid = await mk();
    const paid = await mk();
    const fresh = await mk();
    expect(unpaid.holdExpiresAt).not.toBeNull();
    await call(app, "POST", `/orders/${paid.id}/payments`, {
      kind: "deposit",
      amountMinor: 100,
      method: "card",
    });
    expect((await call(app, "GET", `/orders/${paid.id}`)).body.holdExpiresAt).toBeNull();
    await h.admin.query(
      "update orders.orders set hold_expires_at = now() - interval '1 minute' where id = any($1)",
      [[unpaid.id, paid.id]],
    );
    const q = await call(app, "POST", "/quotes", quoteBody());
    await h.admin.query("update orders.quotes set valid_until = '2020-01-01' where id = $1", [
      q.body.id,
    ]);
    const reservedBefore = (await balance(h, T1, VARIANT_A)).reserved;

    const deps = {
      pool: h.worker,
      inventory,
      docs,
      ids: { uuidv7 },
      now: () => new Date(),
    };
    const n = await runOrderExpirySweep(deps);
    expect(n).toBeGreaterThanOrEqual(2);
    expect((await call(app, "GET", `/orders/${unpaid.id}`)).body.status).toBe("cancelled");
    expect((await call(app, "GET", `/orders/${paid.id}`)).body.status).toBe("confirmed");
    expect((await call(app, "GET", `/orders/${fresh.id}`)).body.status).toBe("confirmed");
    expect((await balance(h, T1, VARIANT_A)).reserved).toBe(reservedBefore - 2);
    const st = await h.admin.query<{ status: string }>(
      "select status from orders.quotes where id = $1",
      [q.body.id],
    );
    expect(st.rows[0]?.status).toBe("expired");
    expect(await runOrderExpirySweep(deps)).toBe(0);
  });
});

describe("worker discovery", () => {
  it("gives a bare wb_worker query no cross-tenant rows; the discovery functions return ids only", async () => {
    await seedStock(h, T1, VARIANT_A, "10");
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody({ customerId: CUSTOMER }));
    await call(app, "POST", `/orders/${o.body.id}/confirm`, none);
    await call(app, "POST", "/quotes", quoteBody());
    for (const table of ["orders.orders", "orders.quotes", "orders.customer_messages"]) {
      const all = await h.admin.query<{ n: number }>(`select count(*)::int as n from ${table}`);
      expect(all.rows[0]?.n).toBeGreaterThan(0);
      const bare = await h.worker.query<{ n: number }>(`select count(*)::int as n from ${table}`);
      expect(bare.rows[0]?.n, table).toBe(0);
    }
    const open = await h.worker.query<{ t: string }>(
      "select t from orders.tenants_with_open_messages() t",
    );
    expect(open.rows.map((r) => r.t)).toContain(T1);
    const capped = await h.worker.query("select * from orders.due_holds(now(), 5000, '{}')");
    expect(capped.rows).toHaveLength(0);
  });
});

describe("customer messages", () => {
  const msgs = (orderId: string) =>
    h.admin.query<{
      kind: string;
      subject: string;
      body: string;
      status: string;
      attempts: number;
    }>(
      "select kind, subject, body, status, attempts from orders.customer_messages where order_id = $1 order by created_at",
      [orderId],
    );

  it("queues one in the status change's transaction, only for orders with a customer", async () => {
    await seedStock(h, T1, VARIANT_A, "10");
    const app = owner();
    const anon = await call(app, "POST", "/orders", orderBody());
    await call(app, "POST", `/orders/${anon.body.id}/confirm`, none);
    expect((await msgs(anon.body.id as string)).rows).toEqual([]);

    const o = await call(app, "POST", "/orders", orderBody({ customerId: CUSTOMER }));
    expect((await call(app, "POST", `/orders/${o.body.id}/confirm`, none)).status).toBe(200);
    const [m] = (await msgs(o.body.id as string)).rows;
    expect(m).toMatchObject({ kind: "order_confirmed", status: "pending", attempts: 0 });
    expect(m?.subject).toMatch(/O-\d{6}/);
    expect(m?.body).toContain("Corner Shop, Main St");
    // A refused transition queues nothing.
    expect((await call(app, "POST", `/orders/${o.body.id}/confirm`, none)).status).toBe(409);
    expect((await msgs(o.body.id as string)).rows).toHaveLength(1);
  });

  it("sends each at most once, skips customers without email, and holds on a retryable error", async () => {
    await seedStock(h, T1, VARIANT_A, "10");
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody({ customerId: CUSTOMER }));
    await call(app, "POST", `/orders/${o.body.id}/confirm`, none);
    await call(app, "POST", `/orders/${o.body.id}/cancel`, none);
    expect((await msgs(o.body.id as string)).rows.map((r) => r.kind)).toEqual([
      "order_confirmed",
      "order_cancelled",
    ]);

    const outbox: { to: string; subject: string }[] = [];
    const base = {
      pool: h.worker,
      now: () => new Date(),
      logger: { error: () => undefined },
      contacts: { email: () => Promise.resolve("buyer@example.test") },
    };
    const outage = Object.assign(new Error("down"), { retryable: true });
    const down = { send: () => Promise.reject(outage) };
    expect(await runCustomerMessages({ ...base, mailer: down })).toBe(0);
    expect((await msgs(o.body.id as string)).rows.every((r) => r.status === "pending")).toBe(true);

    const up = {
      send: (m: { to: string; subject: string }) => (outbox.push(m), Promise.resolve()),
    };
    const sent = await runCustomerMessages({ ...base, mailer: up });
    expect(sent).toBeGreaterThanOrEqual(2);
    expect(
      outbox.filter((m) => m.subject.includes((o.body.orderRef as string | undefined) ?? "O-")),
    ).not.toHaveLength(0);
    expect((await msgs(o.body.id as string)).rows.map((r) => r.status)).toEqual(["sent", "sent"]);
    expect(await runCustomerMessages({ ...base, mailer: up })).toBe(0);

    const o2 = await call(app, "POST", "/orders", orderBody({ customerId: CUSTOMER }));
    await call(app, "POST", `/orders/${o2.body.id}/confirm`, none);
    await runCustomerMessages({
      ...base,
      contacts: { email: () => Promise.resolve(null) },
      mailer: up,
    });
    expect((await msgs(o2.body.id as string)).rows.map((r) => r.status)).toEqual(["skipped"]);
  });
});

describe("message history", () => {
  it("lists an order's and a quote's messages oldest first, for its tenant only", async () => {
    await seedStock(h, T1, VARIANT_A, "10");
    const app = owner();
    const o = await call(app, "POST", "/orders", orderBody({ customerId: CUSTOMER }));
    const id = o.body.id as string;
    expect((await call(app, "GET", `/orders/${id}/messages`)).body).toEqual({ items: [] });
    await call(app, "POST", `/orders/${id}/confirm`, none);
    await call(app, "POST", `/orders/${id}/cancel`, none);
    const res = await call(app, "GET", `/orders/${id}/messages`);
    expect(res.status).toBe(200);
    const items = res.body.items as {
      kind: string;
      status: string;
      subject: string;
      body: string;
    }[];
    expect(items.map((m) => [m.kind, m.status])).toEqual([
      ["order_confirmed", "pending"],
      ["order_cancelled", "pending"],
    ]);
    expect(items[0]?.subject).toMatch(/O-\d{6}/);

    const q = await call(app, "POST", "/quotes", quoteBody({ customerId: CUSTOMER }));
    await call(app, "POST", `/quotes/${q.body.id}/send`, none);
    const qm = await call(app, "GET", `/quotes/${q.body.id}/messages`);
    expect((qm.body.items as { kind: string }[]).map((m) => m.kind)).toEqual(["quote_sent"]);

    expect((await call(owner(T2), "GET", `/orders/${id}/messages`)).status).toBe(404);
    expect((await call(owner(T2), "GET", `/quotes/${q.body.id}/messages`)).status).toBe(404);
    expect((await call(appFor(h, T1, "nobody"), "GET", `/orders/${id}/messages`)).status).toBe(404);

    // Plan check: with seq scans priced out, each history read uses the message partial index
    // (the one-row document lookup takes any tenant-leading index on a table this small).
    for (const [doc, docId, idx] of [
      ["order", id, "customer_messages_order_idx"],
      ["quote", q.body.id as string, "customer_messages_quote_idx"],
    ] as const) {
      const used = await withTenantTx(h.pool, { tenantId: T1, requestId: "x" }, async (tx) => {
        const seen: { text: string; values: unknown[] }[] = [];
        await listMessages(
          {
            db: tx.db,
            query: (text, values) => {
              seen.push({ text, values: values ?? [] });
              return tx.query(text, values);
            },
          },
          T1,
          doc,
          docId,
        );
        await tx.query("set local enable_seqscan = off");
        const plan = await tx.query<{ "QUERY PLAN": unknown }>(
          `explain (format json) ${seen[0]?.text ?? ""}`,
          seen[0]?.values,
        );
        return JSON.stringify(plan.rows[0]?.["QUERY PLAN"]);
      });
      expect(used).toContain(idx);
      expect(used).not.toContain("Seq Scan");
    }
  });
});

describe("quote pdf", () => {
  it("renders a quote PDF for its tenant only", async () => {
    const app = owner();
    const q = await call(app, "POST", "/quotes", quoteBody());
    const id = q.body.id as string;
    const res = await app.request(`/v1/orders/quotes/${id}/pdf`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toContain(`${q.body.quoteRef as string}.pdf`);
    const head = new TextDecoder().decode((await res.arrayBuffer()).slice(0, 5));
    expect(head).toBe("%PDF-");
    expect((await owner(T2).request(`/v1/orders/quotes/${id}/pdf`)).status).toBe(404);
  });
});
