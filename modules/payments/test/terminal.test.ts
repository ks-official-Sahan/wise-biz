import { withTenantTx } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { claimSaleTender, refundSaleCaptures } from "../src/application/terminal.ts";

import { appFor, fakeOrders, hook, ids, newSim, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";

let f: Fixture;
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  await f.drop();
});

interface View {
  id: string;
  state: string;
  qrPayload: string | null;
}

function world() {
  const gateway = newSim();
  const T = uuidv7();
  const D = uuidv7();
  const deps = { gateway, orders: fakeOrders() };
  const app = appFor(f.pool, deps, { device: { deviceId: D, tenantId: T } });
  const other = appFor(f.pool, deps, { device: { deviceId: uuidv7(), tenantId: T } });
  const open = (a = app, body: object = { id: uuidv7(), amountMinor: 1500, currency: "USD" }) =>
    a.request("/v1/payments/terminal/intents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const row = async (id: string) =>
    (await f.admin.query("select * from payments.intents where id = $1", [id])).rows[0] as Record<
      string,
      unknown
    >;
  const capture = async (id: string) =>
    hook(app, "simulator", await gateway.complete(String((await row(id)).provider_ref), "approve"));
  const t = { tenantId: T, terminalId: D, requestId: "req-12345678", now: new Date(), ids };
  const inTx = <R>(fn: (tx: Parameters<Parameters<typeof withTenantTx>[2]>[0]) => Promise<R>) =>
    withTenantTx(f.pool, { tenantId: T, requestId: "req-12345678" }, fn);
  return { gateway, T, D, app, other, open, row, capture, t, inTx };
}

describe("terminal QR tender", () => {
  it("opens a QR under the terminal's id; a retry replays; another amount is 409", async () => {
    const w = world();
    const id = uuidv7();
    const r = await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    expect(r.status).toBe(201);
    const v = (await r.json()) as View;
    expect(v).toMatchObject({ id, state: "pending" });
    expect(v.qrPayload).toContain("WBSIM:");
    expect(await w.row(id)).toMatchObject({ terminal_id: w.D, method: "qr", order_id: null });

    const again = await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as View).id).toBe(id);
    expect((await w.open(w.app, { id, amountMinor: 1600, currency: "USD" })).status).toBe(409);
  });

  it("another terminal cannot open, read or cancel it (404); a user session is 401", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    expect((await w.open(w.other, { id, amountMinor: 1500, currency: "USD" })).status).toBe(404);
    expect((await w.other.request(`/v1/payments/terminal/intents/${id}`)).status).toBe(404);
    expect(
      (await w.other.request(`/v1/payments/terminal/intents/${id}/cancel`, { method: "POST" }))
        .status,
    ).toBe(404);
    const user = appFor(f.pool, { gateway: w.gateway, orders: fakeOrders() }, { tenantId: w.T });
    expect((await user.request(`/v1/payments/terminal/intents/${id}`)).status).toBe(401);
  });

  it("rejects a non-v7 id", async () => {
    const w = world();
    const r = await w.open(w.app, {
      id: "01900000-0000-4000-8000-000000000001",
      amountMinor: 1,
      currency: "USD",
    });
    expect(r.status).toBe(422);
  });

  it("polls to succeeded; cancel after capture answers succeeded, not 409", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    expect((await w.capture(id)).status).toBe(200);
    const poll = await w.app.request(`/v1/payments/terminal/intents/${id}`);
    expect(((await poll.json()) as View).state).toBe("succeeded");
    const c = await w.app.request(`/v1/payments/terminal/intents/${id}/cancel`, { method: "POST" });
    expect(c.status).toBe(200);
    expect(((await c.json()) as View).state).toBe("succeeded");
  });

  it("cancel closes an open QR at the gateway too", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    const ref = String((await w.row(id)).provider_ref);
    const c = await w.app.request(`/v1/payments/terminal/intents/${id}/cancel`, { method: "POST" });
    expect(((await c.json()) as View).state).toBe("canceled");
    expect(w.gateway.payment(ref)?.state).toBe("canceled");
  });

  it("a sale claims a capture once, for exactly its amount; void refunds it", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    const saleId = uuidv7();
    const claim = (o: Partial<{ saleId: string; amountMinor: number; currency: string }> = {}) =>
      w.inTx((tx) =>
        claimSaleTender(tx, w.t, {
          intentId: id,
          saleId,
          amountMinor: 1500,
          currency: "USD",
          ...o,
        }),
      );
    expect(await claim()).toBe(false); // not captured yet
    await w.capture(id);
    expect(await claim({ amountMinor: 1400 })).toBe(false);
    expect(await claim({ currency: "EUR" })).toBe(false);
    expect(await claim()).toBe(true);
    expect(await claim()).toBe(true); // same sale: idempotent
    expect(await claim({ saleId: uuidv7() })).toBe(false);
    expect(
      await w.inTx((tx) =>
        claimSaleTender(
          tx,
          { ...w.t, terminalId: uuidv7() },
          {
            intentId: id,
            saleId,
            amountMinor: 1500,
            currency: "USD",
          },
        ),
      ),
    ).toBe(false);

    const queued = await w.inTx((tx) =>
      refundSaleCaptures(tx, w.t, { saleId, currency: "USD", reason: "sale_voided" }),
    );
    expect(queued).toBe(1500);
    const refunds = (
      await f.admin.query(
        "select reason, amount_minor from payments.refunds where intent_id = $1",
        [id],
      )
    ).rows;
    expect(refunds).toEqual([{ reason: "sale_voided", amount_minor: "1500" }]);
    // Nothing left to refund.
    expect(
      await w.inTx((tx) =>
        refundSaleCaptures(tx, w.t, { saleId, currency: "USD", reason: "sale_returned" }),
      ),
    ).toBe(0);
  });

  it("a partial return refunds only its amount; a claimed intent refuses a manual refund", async () => {
    const w = world();
    const id = uuidv7();
    await w.open(w.app, { id, amountMinor: 1500, currency: "USD" });
    await w.capture(id);
    const saleId = uuidv7();
    await w.inTx((tx) =>
      claimSaleTender(tx, w.t, { intentId: id, saleId, amountMinor: 1500, currency: "USD" }),
    );
    const queued = await w.inTx((tx) =>
      refundSaleCaptures(tx, w.t, {
        saleId,
        currency: "USD",
        reason: "sale_returned",
        intentId: id,
        amountMinor: 500,
      }),
    );
    expect(queued).toBe(500);
    expect(Number((await w.row(id)).refunded_minor)).toBe(500);

    const staff = appFor(f.pool, { gateway: w.gateway, orders: fakeOrders() }, { tenantId: w.T });
    const r = await staff.request(`/v1/payments/intents/${id}/refunds`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `k-${uuidv7()}` },
      body: JSON.stringify({ amountMinor: 100, reason: "manual" }),
    });
    expect(r.status).toBe(409);
  });
});
