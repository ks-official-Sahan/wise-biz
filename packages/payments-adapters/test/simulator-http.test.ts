import { describe, expect, it } from "vitest";

import { WebhookSignatureError } from "../src/gateway.ts";
import {
  SIMULATOR_REQUEST_HEADER,
  createSimulator,
  createSimulatorClient,
  simulatorHandler,
} from "../src/simulator/index.ts";

import type { Simulator } from "../src/simulator/index.ts";

const SECRET = "s".repeat(40);
const URL_BASE = "http://api.test/v1/payments/sim";
const create = (key: string) => ({
  intentId: "i1",
  amountMinor: 1000,
  currency: "USD",
  method: "card_online" as const,
  expiresAt: new Date("2026-01-01T00:00:00Z"),
  idempotencyKey: key,
});

function wire(
  opts: { secret?: string; clock?: () => Date; sim?: Simulator; tamper?: boolean } = {},
) {
  const sim = opts.sim ?? createSimulator({ secret: SECRET, baseUrl: URL_BASE });
  const handler = simulatorHandler(sim, SECRET);
  const client = createSimulatorClient({
    secret: opts.secret ?? SECRET,
    apiUrl: URL_BASE,
    clock: opts.clock,
    fetch: async (req) => {
      if (!opts.tamper) return handler(req);
      const raw = new Uint8Array(await req.arrayBuffer());
      raw[raw.length - 2] = (raw[raw.length - 2] ?? 0) ^ 1;
      return handler(new Request(req.url, { method: req.method, headers: req.headers, body: raw }));
    },
  });
  return { sim, client, handler };
}

describe("simulator http", () => {
  it("round-trips create, cancel and refund", async () => {
    const { sim, client } = wire();
    const a = await client.createIntent(create("k"));
    expect(await client.createIntent(create("k"))).toEqual(a);
    expect(sim.payment(a.providerRef)?.state).toBe("pending");
    await client.cancel(a.providerRef);
    expect(sim.payment(a.providerRef)?.state).toBe("canceled");
    await client.cancel("unknown");

    const b = await client.createIntent(create("k2"));
    await sim.complete(b.providerRef, "approve");
    const r = {
      providerRef: b.providerRef,
      amountMinor: 300,
      currency: "USD",
      idempotencyKey: "r1",
    };
    const res = await client.refund(r);
    expect(res.state).toBe("succeeded");
    expect(await client.refund(r)).toEqual(res);
    expect(sim.ledger().map((e) => e.kind)).toEqual(["capture", "refund"]);
  });

  it("client verifies webhooks the same way", async () => {
    const { sim, client } = wire();
    const { providerRef } = await client.createIntent(create("k"));
    const w = await sim.complete(providerRef, "approve");
    const e = await client.parseWebhook(w.body, (n) => w.headers[n], new Date());
    expect(e.type).toBe("payment.succeeded");
    await expect(client.parseWebhook(w.body, () => undefined, new Date())).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
  });

  it("rejects tampered body, stale timestamp, wrong secret with 401", async () => {
    await expect(wire({ tamper: true }).client.createIntent(create("k"))).rejects.toThrow("401");
    const old = () => new Date(Date.now() - 301_000);
    await expect(wire({ clock: old }).client.createIntent(create("k"))).rejects.toThrow("401");
    await expect(wire({ secret: "z".repeat(40) }).client.createIntent(create("k"))).rejects.toThrow(
      "401",
    );
  });

  it("401 for a request signed with the webhook key: one secret, two derived keys", async () => {
    const { handler } = wire();
    const { signHeader, importKey, enc } = await import("../src/simulator/http.ts");
    const t = String(Math.floor(Date.now() / 1000));
    const body = enc.encode("{}");
    const sig = await signHeader(await importKey(SECRET, "webhook"), t, "POST /api/intents.", body);
    const res = await handler(
      new Request("http://x/mount/api/intents", {
        method: "POST",
        headers: { [SIMULATOR_REQUEST_HEADER]: sig },
        body,
      }),
    );
    expect(res.status).toBe(401);
  });

  it("404 unknown route and non-POST; 401 missing header; 400 bad input", async () => {
    const { handler, sim } = wire();
    const signed = async (method: string, path: string, body = "") => {
      // sign through a client-shaped call: reuse the real signer
      const { signHeader, importKey, enc } = await import("../src/simulator/http.ts");
      const t = String(Math.floor(Date.now() / 1000));
      const sig = await signHeader(
        await importKey(SECRET, "request"),
        t,
        `${method} ${path}.`,
        enc.encode(body),
      );
      return handler(
        new Request(`http://x/mount${path}`, {
          method,
          headers: { [SIMULATOR_REQUEST_HEADER]: sig },
          ...(method === "GET" ? {} : { body }),
        }),
      );
    };
    expect((await signed("POST", "/api/nope")).status).toBe(404);
    expect((await signed("GET", "/api/intents")).status).toBe(404);
    expect(
      (await handler(new Request("http://x/api/intents", { method: "POST", body: "{}" }))).status,
    ).toBe(401);
    expect((await signed("POST", "/api/intents", "not json")).status).toBe(400);
    expect((await signed("POST", "/api/intents", "[1]")).status).toBe(400);
    expect((await signed("POST", "/api/intents", "{}")).status).toBe(400);
    const bad = { ...create("k"), expiresAt: "nope" };
    expect((await signed("POST", "/api/intents", JSON.stringify(bad))).status).toBe(400);
    const neg = { ...create("k"), expiresAt: "2026-01-01T00:00:00Z", amountMinor: -5 };
    expect((await signed("POST", "/api/intents", JSON.stringify(neg))).status).toBe(400);
    expect(sim.ledger()).toHaveLength(0);
  });

  it("client throws on 409 without leaking detail", async () => {
    const base = createSimulator({ secret: SECRET, baseUrl: URL_BASE });
    const sim: Simulator = {
      ...base,
      cancel: () => Promise.reject(new Error("payment already succeeded for 1000 USD")),
    };
    const { client } = wire({ sim });
    const err = await client.cancel("sim_x").then(
      () => new Error("resolved"),
      (e: unknown) => e as Error,
    );
    expect(err.message).toBe("simulator gateway error 409");
  });
});

describe("simulator http settlements", () => {
  it("serves settlements signed; bad body 400; bad signature 401", async () => {
    const { sim, client, handler } = wire();
    const a = await client.createIntent(create("k"));
    await sim.complete(a.providerRef, "approve");
    const from = new Date(Date.now() - 60_000);
    const to = new Date(Date.now() + 60_000);
    const lines = await client.settlements?.(from, to);
    expect(lines).toHaveLength(1);
    expect(lines?.[0]?.settledAt).toBeInstanceOf(Date);
    expect(lines?.[0]).toMatchObject({ kind: "capture", reference: "i1", amountMinor: 1000 });
    expect(await client.settlements?.(new Date(0), new Date(1))).toEqual([]);
    const bad = await handler(
      new Request(`${URL_BASE}/api/settlements`, { method: "POST", body: "{}" }),
    );
    expect(bad.status).toBe(401);
    await expect(wire({ tamper: true }).client.settlements?.(from, to)).rejects.toThrow("401");
  });
});
