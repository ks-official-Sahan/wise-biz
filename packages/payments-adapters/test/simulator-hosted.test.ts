import { describe, expect, it } from "vitest";

import { createSimulator, simulatorHostedPage } from "../src/simulator/index.ts";

import type { GatewayEvent } from "../src/gateway.ts";
import type { SignedWebhook } from "../src/simulator/index.ts";

const BASE = "http://api.test/v1/payments/sim";
const RETURN = "http://shop.test/o/123?x=1";

async function setup(returnUrl: string | null = RETURN, accept = true) {
  const sim = createSimulator({ secret: "s".repeat(40), baseUrl: BASE });
  const created = await sim.createIntent({
    intentId: "i1",
    amountMinor: 12_345,
    currency: "USD",
    method: "card_online",
    returnUrl: returnUrl ?? undefined,
    expiresAt: new Date("2027-01-01T00:00:00Z"),
    idempotencyKey: "k1",
  });
  const sent: GatewayEvent[] = [];
  const deliver = async (w: SignedWebhook): Promise<boolean> => {
    sent.push(await sim.parseWebhook(w.body, (n) => w.headers[n], new Date()));
    return accept;
  };
  const handle = simulatorHostedPage(sim);
  const url = created.redirectUrl ?? "";
  const post = (outcome: string, at = url) =>
    handle(
      new Request(at, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ outcome }).toString(),
      }),
      deliver,
    );
  return { sim, url, ref: created.providerRef, sent, handle, deliver, post };
}

describe("simulator hosted page", () => {
  it("shows the amount and a form under a strict CSP that allows the return origin", async () => {
    const { handle, deliver, url } = await setup();
    const res = await handle(new Request(url), deliver);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("$123.45");
    expect(html).toContain('<form method="post">');
    expect(html).not.toMatch(/<script|style=/);
    expect(html).toContain('href="http://shop.test/o/123?x=1"');
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; form-action 'self' http://shop.test; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("approve: delivers a signed payment.succeeded, then 303s to the return URL", async () => {
    const { post, sent, sim, ref } = await setup();
    const res = await post("approve");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(RETURN);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "payment.succeeded",
      providerRef: ref,
      amountMinor: 12_345,
    });
    expect(sim.payment(ref)?.state).toBe("succeeded");
  });

  it("decline without a return URL: shows a result page and delivers payment.failed", async () => {
    const { post, sent } = await setup(null);
    const res = await post("decline");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Payment declined");
    expect(sent[0]?.type).toBe("payment.failed");
  });

  it("a second submit is refused and sends nothing more", async () => {
    const { post, sent, handle, deliver, url } = await setup();
    await post("approve");
    expect((await post("decline")).status).toBe(409);
    expect(sent).toHaveLength(1);
    expect(await (await handle(new Request(url), deliver)).text()).toContain(
      "This payment is succeeded",
    );
  });

  it("a canceled payment cannot be paid from the page", async () => {
    const { post, sent, sim, ref } = await setup();
    await sim.cancel(ref);
    expect((await post("approve")).status).toBe(409);
    expect(sent).toHaveLength(0);
  });

  it("rejects unknown refs, bad outcomes and other methods", async () => {
    const { post, handle, deliver, url, sent } = await setup();
    expect((await post("approve", `${BASE}/pay/sim_nope`)).status).toBe(404);
    expect((await post("approve", `${BASE}/pay/<script>`)).status).toBe(404);
    expect((await post("refund")).status).toBe(400);
    expect((await handle(new Request(url, { method: "PUT" }), deliver)).status).toBe(405);
    expect(sent).toHaveLength(0);
  });

  it("502 when the shop did not accept the webhook", async () => {
    const { post } = await setup(RETURN, false);
    const res = await post("approve");
    expect(res.status).toBe(502);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses a return URL that is not http(s)", async () => {
    const sim = createSimulator({ secret: "s".repeat(40), baseUrl: BASE });
    await expect(
      sim.createIntent({
        intentId: "i2",
        amountMinor: 100,
        currency: "USD",
        method: "card_online",
        returnUrl: "javascript:alert(1)",
        expiresAt: new Date("2027-01-01T00:00:00Z"),
        idempotencyKey: "k2",
      }),
    ).rejects.toThrow(RangeError);
  });
});
