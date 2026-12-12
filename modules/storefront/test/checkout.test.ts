import { DomainError } from "@wise-biz/errors";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { returnUrlFor } from "../src/checkout.ts";

import { BASE, appFor, emptyPorts, putSite, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";
import type { SfOrder, StorefrontPorts } from "../src/index.ts";

const A = "0192f8c6-0000-7000-8000-0000000000a1";
const BRANCH = "0192f8c6-0000-7000-8000-0000000000b1";
const LOC = "0192f8c6-0000-7000-8000-0000000000b2";
const LIST = "0192f8c6-0000-7000-8000-0000000000b3";
const VAR = "0192f8c6-0000-7000-8000-00000000d001";
const HOST = `acme.${BASE}`;
const T0 = Date.UTC(2026, 0, 1);

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
  const owner = appFor(fx.pool, { tenantId: A, role: "owner" });
  expect(
    (await putSite(owner, { subdomain: "acme", enabled: true, customDomain: null })).status,
  ).toBe(200);
});
afterAll(async () => {
  await fx.drop();
});

const setPickup = async (on: boolean) => {
  const owner = appFor(fx.pool, { tenantId: A, role: "owner" });
  const pickup = on
    ? { pickupBranchId: BRANCH, pickupLocationId: LOC }
    : { pickupBranchId: null, pickupLocationId: null };
  expect(
    (await putSite(owner, { subdomain: "acme", enabled: true, customDomain: null, ...pickup }))
      .status,
  ).toBe(200);
};

/** Fake ports: one customer per email, orders kept in memory, codes captured instead of mailed. */
function fakes() {
  const sent: { to: string; code: string }[] = [];
  const customers = new Map<string, string>();
  const orders = new Map<string, { order: SfOrder; customerId: string }>();
  let n = 0;
  const placed = vi.fn<StorefrontPorts["placeOrder"]>((_tx, ctx, input) => {
    n += 1;
    const order: SfOrder = {
      id: ctx.ids.uuidv7(),
      orderRef: `W-${String(n)}`,
      status: "pending",
      currency: "USD",
      discountMinor: 0,
      taxMinor: 0,
      totalMinor: 500,
      paidMinor: 0,
      payOnline: true,
      createdAt: ctx.now.toISOString(),
      lines: input.lines.map((l) => ({ ...l, name: "Tea", unitPriceMinor: 500, totalMinor: 500 })),
    };
    orders.set(order.id, { order, customerId: ctx.customerId });
    return Promise.resolve(order);
  });
  const ports: StorefrontPorts = {
    ...emptyPorts,
    checkoutPriceList: () => Promise.resolve({ id: LIST, currency: "USD" }),
    sendSignInCode: ({ to, code }) => {
      sent.push({ to, code });
      return Promise.resolve();
    },
    shopperCustomer: (_tx, ctx, email) => {
      const id = customers.get(email) ?? ctx.ids.uuidv7();
      customers.set(email, id);
      return Promise.resolve(id);
    },
    placeOrder: placed,
    order: (_tx, ctx, id) => {
      const o = orders.get(id);
      return Promise.resolve(o?.customerId === ctx.customerId ? o.order : undefined);
    },
  };
  const opened = vi.fn<StorefrontPorts["openPayment"]>((_tx, _ctx, orderId) =>
    Promise.resolve(`pay-${orderId}`),
  );
  const redirected = vi.fn<StorefrontPorts["paymentRedirect"]>(
    (_pool, _ctx, paymentId, returnUrl) =>
      Promise.resolve(`http://gw.test/pay/${paymentId}?r=${encodeURIComponent(returnUrl)}`),
  );
  ports.openPayment = opened;
  ports.paymentRedirect = redirected;
  return { ports, sent, placed, opened, redirected };
}

const post = (
  ports: StorefrontPorts,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  now = T0,
) =>
  appFor(fx.pool, { ports, clock: { now: () => now } }).request(`/v1/storefront/public${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-storefront-host": HOST, ...headers },
    body: JSON.stringify(body),
  });

const signIn = async (ports: StorefrontPorts, sent: { code: string }[], email: string) => {
  expect((await post(ports, "/otp", { email })).status).toBe(202);
  const code = sent.at(-1)?.code ?? "";
  const res = await post(ports, "/otp/verify", { email, code });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
};

describe("shopper sign-in (email code)", () => {
  it("unknown host is 404; codes are 6 digits and normalised email", async () => {
    const { ports, sent } = fakes();
    const miss = await appFor(fx.pool, { ports }).request("/v1/storefront/public/otp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-storefront-host": `nope.${BASE}` },
      body: JSON.stringify({ email: "a@b.co" }),
    });
    expect(miss.status).toBe(404);
    const res = await post(ports, "/otp", { email: " Ann@Example.com " });
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "ann@example.com" });
    expect(sent[0]?.code).toMatch(/^\d{6}$/);
  });

  it("throttles to 3 codes per 10 minutes but still answers 202", async () => {
    const { ports, sent } = fakes();
    for (let i = 0; i < 4; i++)
      expect((await post(ports, "/otp", { email: "throttle@example.com" })).status).toBe(202);
    expect(sent).toHaveLength(3);
    expect(
      (await post(ports, "/otp", { email: "throttle@example.com" }, {}, T0 + 11 * 60_000)).status,
    ).toBe(202);
    expect(sent).toHaveLength(4);
  });

  it("verify issues a session; the code is single use", async () => {
    const { ports, sent } = fakes();
    await post(ports, "/otp", { email: "ok@example.com" });
    const code = sent[0]?.code ?? "";
    const res = await post(ports, "/otp/verify", { email: "OK@example.com", code });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresAt: string };
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Date(body.expiresAt).getTime()).toBe(T0 + 30 * 24 * 60 * 60_000);
    expect((await post(ports, "/otp/verify", { email: "ok@example.com", code })).status).toBe(401);
  });

  it("kills a code after 5 wrong guesses, even for the right code", async () => {
    const { ports, sent } = fakes();
    await post(ports, "/otp", { email: "guess@example.com" });
    const code = sent[0]?.code ?? "";
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++)
      expect(
        (await post(ports, "/otp/verify", { email: "guess@example.com", code: wrong })).status,
      ).toBe(401);
    expect((await post(ports, "/otp/verify", { email: "guess@example.com", code })).status).toBe(
      401,
    );
  });

  it("rejects an expired code", async () => {
    const { ports, sent } = fakes();
    await post(ports, "/otp", { email: "late@example.com" });
    const code = sent[0]?.code ?? "";
    const res = await post(
      ports,
      "/otp/verify",
      { email: "late@example.com", code },
      {},
      T0 + 10 * 60_000 + 1,
    );
    expect(res.status).toBe(401);
  });

  it("rejects malformed bodies", async () => {
    const { ports } = fakes();
    expect((await post(ports, "/otp", { email: "not-an-email" })).status).toBe(422);
    expect((await post(ports, "/otp/verify", { email: "a@b.co", code: "12345" })).status).toBe(422);
  });
});

describe("pickup orders", () => {
  const line = { lines: [{ variantId: VAR, qty: 2 }] };

  it("store says checkout only once pickup is set; orders 409 until then", async () => {
    const { ports, sent } = fakes();
    await setPickup(false);
    const store = await appFor(fx.pool, { ports }).request("/v1/storefront/public/store", {
      headers: { "x-storefront-host": HOST },
    });
    expect(await store.json()).toMatchObject({ checkout: false });
    const token = await signIn(ports, sent, "early@example.com");
    const res = await post(ports, "/orders", line, {
      "x-shopper-token": token,
      "idempotency-key": "key-early-1",
    });
    expect(res.status).toBe(409);
  });

  it("needs a session and an idempotency key", async () => {
    const { ports } = fakes();
    await setPickup(true);
    expect((await post(ports, "/orders", line, { "idempotency-key": "key-anon-1" })).status).toBe(
      401,
    );
    expect(
      (
        await post(ports, "/orders", line, {
          "x-shopper-token": "x".repeat(43),
          "idempotency-key": "key-anon-2",
        })
      ).status,
    ).toBe(401);
    expect((await post(ports, "/orders", line, { "x-shopper-token": "x".repeat(43) })).status).toBe(
      422,
    );
  });

  it("places once per key, replays, rejects key reuse with another body", async () => {
    const { ports, sent, placed } = fakes();
    await setPickup(true);
    const token = await signIn(ports, sent, "buyer@example.com");
    const h = { "x-shopper-token": token, "idempotency-key": "key-buy-0001" };
    const first = await post(ports, "/orders", line, h);
    expect(first.status).toBe(201);
    const order = (await first.json()) as SfOrder;
    expect(order).toMatchObject({ status: "pending", lines: [{ variantId: VAR, qty: "2" }] });
    const again = await post(ports, "/orders", line, h);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(order);
    expect(placed).toHaveBeenCalledTimes(1);
    const other = await post(ports, "/orders", { lines: [{ variantId: VAR, qty: 3 }] }, h);
    expect(other.status).toBe(422);
    expect(await other.json()).toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });
  });

  it("shows an order to its shopper only; sign-out ends the session", async () => {
    const { ports, sent } = fakes();
    await setPickup(true);
    const mine = await signIn(ports, sent, "owner@example.com");
    const theirs = await signIn(ports, sent, "other@example.com");
    const placed = await post(ports, "/orders", line, {
      "x-shopper-token": mine,
      "idempotency-key": "key-own-0001",
    });
    const { id } = (await placed.json()) as SfOrder;
    const read = (token: string) =>
      appFor(fx.pool, { ports }).request(`/v1/storefront/public/orders/${id}`, {
        headers: { "x-storefront-host": HOST, "x-shopper-token": token },
      });
    expect((await read(mine)).status).toBe(200);
    expect((await read(theirs)).status).toBe(404);
    expect((await post(ports, "/signout", {}, { "x-shopper-token": mine })).status).toBe(204);
    expect((await read(mine)).status).toBe(401);
  });
});

describe("pay online", () => {
  const line = { lines: [{ variantId: VAR, qty: 1 }] };
  const place = async (ports: StorefrontPorts, token: string, key: string) =>
    (
      (await (
        await post(ports, "/orders", line, { "x-shopper-token": token, "idempotency-key": key })
      ).json()) as SfOrder
    ).id;

  it("hands the owner the gateway page with a return to their order page; others get 404", async () => {
    const { ports, sent, opened, redirected } = fakes();
    await setPickup(true);
    const mine = await signIn(ports, sent, "payer@example.com");
    const theirs = await signIn(ports, sent, "nosy@example.com");
    const id = await place(ports, mine, "key-pay-0001");
    const res = await post(ports, `/orders/${id}/pay`, {}, { "x-shopper-token": mine });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { redirectUrl } = (await res.json()) as { redirectUrl: string };
    expect(redirectUrl).toBe(
      `http://gw.test/pay/pay-${id}?r=${encodeURIComponent(`https://${HOST}/o/${id}`)}`,
    );
    expect(opened.mock.calls[0]?.[1]).toMatchObject({ tenantId: A });
    expect((await post(ports, `/orders/${id}/pay`, {}, { "x-shopper-token": theirs })).status).toBe(
      404,
    );
    expect(opened).toHaveBeenCalledTimes(1);
    expect(redirected).toHaveBeenCalledTimes(1);
    expect((await post(ports, `/orders/${id}/pay`, {})).status).toBe(401);
    expect(
      (await post(ports, "/orders/not-a-uuid/pay", {}, { "x-shopper-token": mine })).status,
    ).toBe(404);
  });

  it("is 409 when the gateway cannot open the page, and passes payment refusals through", async () => {
    const { ports, sent, opened, redirected } = fakes();
    await setPickup(true);
    const token = await signIn(ports, sent, "late@example.com");
    const id = await place(ports, token, "key-pay-0002");
    redirected.mockResolvedValueOnce(undefined);
    const down = await post(ports, `/orders/${id}/pay`, {}, { "x-shopper-token": token });
    expect(down.status).toBe(409);
    expect(await down.json()).toMatchObject({ code: "CONFLICT" });
    opened.mockRejectedValueOnce(new DomainError("CONFLICT", "order is not open for payment"));
    expect((await post(ports, `/orders/${id}/pay`, {}, { "x-shopper-token": token })).status).toBe(
      409,
    );
  });

  it("builds the return URL from the store host only", () => {
    const o = "0192f8c6-0000-7000-8000-00000000e001";
    expect(returnUrlFor("Shop.Example.com", o)).toBe(`https://shop.example.com/o/${o}`);
    expect(returnUrlFor("demo.shop.localhost:3003", o)).toBe(
      `http://demo.shop.localhost:3003/o/${o}`,
    );
    expect(returnUrlFor("shop.example.com.", o)).toBe(`https://shop.example.com/o/${o}`);
    expect(returnUrlFor("shop.example.com:8443", o)).toBe(`https://shop.example.com/o/${o}`);
    expect(returnUrlFor("evil.com/x", o)).toBeUndefined();
    expect(returnUrlFor("a@evil.com", o)).toBeUndefined();
    expect(returnUrlFor("", o)).toBeUndefined();
  });
});
