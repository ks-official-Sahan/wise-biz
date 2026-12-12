import { describe, expect, it } from "vitest";

import { WebhookSignatureError } from "../src/gateway.ts";
import { createSimulator } from "../src/simulator/index.ts";

import type { SignedWebhook } from "../src/simulator/index.ts";

const SECRET = "s".repeat(40);
const T0 = new Date("2026-01-01T00:00:00Z");
const mk = (secret = SECRET) =>
  createSimulator({ secret, baseUrl: "http://x/sim/", clock: () => T0 });
const hdr = (w: SignedWebhook) => (n: string) => w.headers[n.toLowerCase()];
const input = (key: string, method: "card_online" | "qr" = "card_online", amountMinor = 1000) => ({
  intentId: "i1",
  amountMinor,
  currency: "USD",
  method,
  expiresAt: T0,
  idempotencyKey: key,
});

describe("simulator", () => {
  it("rejects short secret and bad money", async () => {
    expect(() => mk("short")).toThrow(RangeError);
    const s = mk();
    await expect(s.createIntent({ ...input("a"), amountMinor: 1.5 })).rejects.toThrow(RangeError);
    await expect(s.createIntent({ ...input("b"), currency: "usd" })).rejects.toThrow(RangeError);
  });

  it("create is idempotent; formats card and qr", async () => {
    const s = mk();
    const a = await s.createIntent(input("k"));
    expect(await s.createIntent(input("k"))).toEqual(a);
    expect(a.providerRef).toMatch(/^sim_[A-Za-z0-9_-]{24}$/);
    expect(a.redirectUrl).toBe(`http://x/sim/pay/${a.providerRef}`);
    const q = await s.createIntent(input("q", "qr", 250));
    expect(q.qrPayload).toBe(`WBSIM:${q.providerRef}:250:USD`);
    expect(s.payment(q.providerRef)?.state).toBe("pending");
    expect(s.payment("nope")).toBeUndefined();
    expect(s.capabilities.currencies).toEqual(["*"]);
  });

  it("approve gives verified succeeded event with card; decline fails", async () => {
    const s = mk();
    const { providerRef } = await s.createIntent(input("k"));
    const w = await s.complete(providerRef, "approve");
    const e = await s.parseWebhook(w.body, hdr(w), T0);
    expect(e).toMatchObject({
      type: "payment.succeeded",
      providerRef,
      amountMinor: 1000,
      currency: "USD",
      card: { brand: "VISA", last4: "4242" },
    });
    expect(e.card?.authCode).toMatch(/^\d{6}$/);
    expect(e.occurredAt).toEqual(T0);
    expect(s.ledger()).toHaveLength(1);
    await expect(s.complete(providerRef, "approve")).rejects.toThrow();
    expect(s.ledger()).toHaveLength(1);

    const d = await s.createIntent(input("d"));
    const dw = await s.complete(d.providerRef, "decline");
    expect(await s.parseWebhook(dw.body, hdr(dw), T0)).toMatchObject({
      type: "payment.failed",
      failureCode: "declined",
    });
    expect(s.payment(d.providerRef)?.state).toBe("failed");
  });

  it("qr approve has no card", async () => {
    const s = mk();
    const q = await s.createIntent(input("q", "qr"));
    const w = await s.complete(q.providerRef, "approve");
    expect((await s.parseWebhook(w.body, hdr(w), T0)).card).toBeUndefined();
  });

  it("redeliver keeps event id and verifies", async () => {
    const s = mk();
    const { providerRef } = await s.createIntent(input("k"));
    const w = await s.complete(providerRef, "approve");
    const id = (await s.parseWebhook(w.body, hdr(w), T0)).id;
    const w2 = await s.redeliver(id);
    expect((await s.parseWebhook(w2.body, hdr(w2), T0)).id).toBe(id);
    await expect(s.redeliver("evt_none")).rejects.toThrow();
  });

  it("rejects tampered, wrong secret, stale, missing, malformed", async () => {
    const s = mk();
    const { providerRef } = await s.createIntent(input("k"));
    const w = await s.complete(providerRef, "approve");
    const bad = w.body.slice();
    bad[bad.length - 3] = (bad[bad.length - 3] ?? 0) ^ 1;
    await expect(s.parseWebhook(bad, hdr(w), T0)).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(mk("z".repeat(40)).parseWebhook(w.body, hdr(w), T0)).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
    await expect(
      s.parseWebhook(w.body, hdr(w), new Date(T0.getTime() + 301_000)),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(
      s.parseWebhook(w.body, hdr(w), new Date(T0.getTime() - 301_000)),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(s.parseWebhook(w.body, () => undefined, T0)).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
    await expect(s.parseWebhook(w.body, () => "garbage", T0)).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
    // within tolerance still fine
    await expect(
      s.parseWebhook(w.body, hdr(w), new Date(T0.getTime() + 299_000)),
    ).resolves.toBeDefined();
  });

  it("rejects validly signed but malformed bodies", async () => {
    const a = mk();
    // sign arbitrary bytes by reusing redeliver machinery is impossible; build via crypto directly
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signBody = async (obj: object | string) => {
      const body = new TextEncoder().encode(typeof obj === "string" ? obj : JSON.stringify(obj));
      const t = String(T0.getTime() / 1000);
      const pre = new TextEncoder().encode(`${t}.`);
      const data = new Uint8Array([...pre, ...body]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
      const h = `t=${t},v1=${Array.from(mac, (x) => x.toString(16).padStart(2, "0")).join("")}`;
      return a.parseWebhook(body, () => h, T0);
    };
    const ok = {
      id: "e",
      type: "payment.failed",
      data: {
        providerRef: "r",
        amountMinor: 5,
        currency: "USD",
        occurredAt: T0.toISOString(),
        extra: 1,
      },
    };
    await expect(signBody("not json")).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(signBody({ ...ok, type: "nope" })).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(signBody({ ...ok, data: null })).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(signBody({ ...ok, data: { ...ok.data, amountMinor: 0 } })).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
    await expect(signBody({ ...ok, data: { ...ok.data, occurredAt: "x" } })).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
    const e = await signBody({
      ...ok,
      data: {
        ...ok.data,
        card: { brand: "V", last4: "1", authCode: "2" },
        refundRef: "rr",
        failureCode: "f",
      },
    });
    expect(e).toEqual({
      id: "e",
      type: "payment.failed",
      providerRef: "r",
      amountMinor: 5,
      currency: "USD",
      occurredAt: T0,
      refundRef: "rr",
      card: { brand: "V", last4: "1", authCode: "2" },
      failureCode: "f",
    });
  });

  it("cancel then approve is a late capture; cancel idempotent; expire", async () => {
    const s = mk();
    const { providerRef } = await s.createIntent(input("k"));
    await s.cancel(providerRef);
    await s.cancel(providerRef);
    await s.cancel("unknown");
    expect(s.payment(providerRef)?.state).toBe("canceled");
    const w = await s.complete(providerRef, "approve");
    expect((await s.parseWebhook(w.body, hdr(w), T0)).type).toBe("payment.succeeded");
    expect(s.payment(providerRef)?.state).toBe("succeeded");
    expect(s.ledger().filter((x) => x.kind === "capture")).toHaveLength(1);

    const e = await s.createIntent(input("e"));
    const ew = await s.expire(e.providerRef);
    expect(await s.parseWebhook(ew.body, hdr(ew), T0)).toMatchObject({
      type: "payment.canceled",
      failureCode: "expired",
    });
    await expect(s.expire(e.providerRef)).rejects.toThrow();
    await expect(s.complete("unknown", "approve")).rejects.toThrow();
  });

  it("refunds: partial, over-refund fails, idempotent", async () => {
    const s = mk();
    const { providerRef } = await s.createIntent(input("k"));
    const rf = (key: string, amountMinor: number, currency = "USD", ref = providerRef) =>
      s.refund({ providerRef: ref, amountMinor, currency, idempotencyKey: key });
    expect((await rf("r0", 100)).state).toBe("failed"); // not captured yet
    await s.complete(providerRef, "approve");
    const r1 = await rf("r1", 400);
    expect(r1.state).toBe("succeeded");
    expect(r1.refundRef).toMatch(/^simr_/);
    expect(await rf("r1", 400)).toEqual(r1);
    expect((await rf("r2", 600)).state).toBe("succeeded");
    expect((await rf("r3", 1)).state).toBe("failed");
    expect((await rf("r4", 1, "EUR")).state).toBe("failed");
    expect((await rf("r5", 1, "USD", "unknown")).state).toBe("failed");
    expect(
      s
        .ledger()
        .filter((x) => x.kind === "refund")
        .map((x) => x.amountMinor),
    ).toEqual([400, 600]);
    await expect(rf("r6", -1)).rejects.toThrow(RangeError);
  });
});

describe("simulator settlements", () => {
  it("reports ledger lines in [from, to) with references", async () => {
    const s = mk();
    const a = await s.createIntent(input("k"));
    await s.complete(a.providerRef, "approve");
    const r = await s.refund({
      providerRef: a.providerRef,
      amountMinor: 400,
      currency: "USD",
      idempotencyKey: "rf1",
    });
    const day = await s.settlements(T0, new Date(T0.getTime() + 86_400_000));
    expect(day.map((l) => l.kind)).toEqual(["capture", "refund"]);
    expect(day[0]).toMatchObject({ reference: "i1", amountMinor: 1000, settledAt: T0 });
    expect(day[1]).toMatchObject({ reference: "rf1", refundRef: r.refundRef, amountMinor: 400 });
    expect(day[0]?.lineId).toMatch(/^siml_[A-Za-z0-9_-]{24}$/);
    expect(new Set(day.map((l) => l.lineId)).size).toBe(2);
    expect(await s.settlements(new Date(T0.getTime() + 1), new Date(T0.getTime() + 2))).toEqual([]);
    expect(await s.settlements(new Date(T0.getTime() - 5), T0)).toEqual([]);
  });
});
