/**
 * `simulator` gateway (ADR 0032): a dev/test stand-in for a hosted-checkout + QR provider. It signs webhooks exactly
 * like a real gateway would, so the server's verify path is exercised end to end. Universal runtime: WebCrypto only.
 * shortcut: all state is in memory and lost on restart; real gateways are the source of truth. Upgrade: never (dev only).
 */
import { SIMULATOR_SIGNATURE_HEADER, enc, importKey, parseSimWebhook, signHeader } from "./http.ts";

import type {
  GatewayCreate,
  GatewayCreated,
  GatewayEventType,
  GatewayRefund,
  GatewayRefundResult,
} from "../gateway.ts";
import type {
  SignedWebhook,
  SimLedgerEntry,
  SimPayment,
  Simulator,
  SimulatorOptions,
} from "./types.ts";

export * from "./http.ts";
export * from "./hosted.ts";
export type * from "./types.ts";

interface Rec {
  payment: { -readonly [K in keyof SimPayment]: SimPayment[K] };
  captured: number;
  refunded: number;
}

/** Runs sync code as a promise: a throw becomes a rejection, like a real network adapter. */
const settle = <T>(f: () => T): Promise<T> =>
  new Promise((res) => {
    res(f());
  });

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const randomB64url = (n: number): string =>
  b64url(globalThis.crypto.getRandomValues(new Uint8Array(Math.ceil((n * 3) / 4)))).slice(0, n);
const sixDigits = (): string =>
  String((globalThis.crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 1_000_000).padStart(
    6,
    "0",
  );

function assertMoney(amountMinor: number, currency: string): void {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw new RangeError("amountMinor must be a positive safe integer");
  if (!/^[A-Z]{3}$/.test(currency)) throw new RangeError("currency must be 3 uppercase letters");
}

/** The hosted page redirects here and puts the origin in its CSP: only plain http(s) URLs. */
function assertReturnUrl(u: string | undefined): void {
  if (u === undefined) return;
  let p: URL;
  try {
    p = new URL(u);
  } catch {
    throw new RangeError("returnUrl must be an absolute http(s) URL");
  }
  if (p.protocol !== "https:" && p.protocol !== "http:")
    throw new RangeError("returnUrl must be an absolute http(s) URL");
}

export function createSimulator(opts: SimulatorOptions): Simulator {
  if (typeof opts.secret !== "string" || opts.secret.length < 32)
    throw new RangeError("secret must be at least 32 characters");
  const now = opts.clock ?? (() => new Date());
  const base = opts.baseUrl.replace(/\/+$/, "");
  const keyP = importKey(opts.secret, "webhook");

  const byRef = new Map<string, Rec>();
  const byKey = new Map<string, GatewayCreated>();
  const refundByKey = new Map<string, GatewayRefundResult>();
  const events = new Map<string, Uint8Array>();
  const entries: SimLedgerEntry[] = [];

  async function sign(body: Uint8Array): Promise<SignedWebhook> {
    const t = String(Math.floor(now().getTime() / 1000));
    return {
      body,
      headers: { [SIMULATOR_SIGNATURE_HEADER]: await signHeader(await keyP, t, "", body) },
    };
  }

  function emit(
    type: GatewayEventType,
    r: Rec,
    extra: Record<string, unknown> = {},
  ): Promise<SignedWebhook> {
    const id = `evt_${globalThis.crypto.randomUUID()}`;
    const body = enc.encode(
      JSON.stringify({
        id,
        type,
        data: {
          providerRef: r.payment.providerRef,
          amountMinor: r.payment.amountMinor,
          currency: r.payment.currency,
          occurredAt: now().toISOString(),
          ...extra,
        },
      }),
    );
    events.set(id, body);
    return sign(body);
  }

  const must = (ref: string): Rec => {
    const r = byRef.get(ref);
    if (!r) throw new Error("unknown payment");
    return r;
  };

  function capture(r: Rec): void {
    r.payment.state = "succeeded";
    r.captured = r.payment.amountMinor;
    entries.push({
      providerRef: r.payment.providerRef,
      kind: "capture",
      amountMinor: r.captured,
      currency: r.payment.currency,
      at: now(),
      intentId: r.payment.intentId,
      lineId: `siml_${randomB64url(24)}`,
      reference: r.payment.intentId,
    });
  }

  return {
    provider: "simulator",
    // "*" = any ISO 4217 code; the simulator does not restrict currencies.
    capabilities: {
      methods: ["card_online", "qr"],
      refunds: true,
      partialRefunds: true,
      currencies: ["*"],
    },

    createIntent: (input: GatewayCreate): Promise<GatewayCreated> =>
      settle(() => {
        const prior = byKey.get(input.idempotencyKey);
        if (prior) return prior;
        assertMoney(input.amountMinor, input.currency);
        assertReturnUrl(input.returnUrl);
        const providerRef = `sim_${randomB64url(24)}`;
        byRef.set(providerRef, {
          payment: {
            providerRef,
            intentId: input.intentId,
            amountMinor: input.amountMinor,
            currency: input.currency,
            method: input.method,
            state: "pending",
            returnUrl: input.returnUrl,
          },
          captured: 0,
          refunded: 0,
        });
        const created: GatewayCreated =
          input.method === "qr"
            ? {
                providerRef,
                qrPayload: `WBSIM:${providerRef}:${String(input.amountMinor)}:${input.currency}`,
              }
            : { providerRef, redirectUrl: `${base}/pay/${providerRef}` };
        byKey.set(input.idempotencyKey, created);
        return created;
      }),

    cancel: (providerRef: string): Promise<void> =>
      settle(() => {
        const r = byRef.get(providerRef);
        if (r?.payment.state === "pending") r.payment.state = "canceled";
      }),

    refund: (input: GatewayRefund): Promise<GatewayRefundResult> =>
      settle(() => {
        const prior = refundByKey.get(input.idempotencyKey);
        if (prior) return prior;
        assertMoney(input.amountMinor, input.currency);
        const r = byRef.get(input.providerRef);
        const refundRef = `simr_${randomB64url(24)}`;
        const ok =
          r !== undefined &&
          r.captured > 0 &&
          r.payment.currency === input.currency &&
          input.amountMinor <= r.captured - r.refunded;
        if (ok) {
          r.refunded += input.amountMinor;
          entries.push({
            providerRef: r.payment.providerRef,
            kind: "refund",
            amountMinor: input.amountMinor,
            currency: input.currency,
            at: now(),
            intentId: r.payment.intentId,
            lineId: `siml_${randomB64url(24)}`,
            refundRef,
            reference: input.idempotencyKey,
          });
        }
        const result: GatewayRefundResult = { refundRef, state: ok ? "succeeded" : "failed" };
        refundByKey.set(input.idempotencyKey, result);
        return result;
      }),

    settlements: (from, to) =>
      settle(() =>
        entries
          .filter((e) => e.at >= from && e.at < to)
          .map((e) => ({
            lineId: e.lineId,
            kind: e.kind,
            providerRef: e.providerRef,
            refundRef: e.refundRef,
            reference: e.reference,
            amountMinor: e.amountMinor,
            currency: e.currency,
            settledAt: e.at,
          })),
      ),

    parseWebhook: async (raw, header, at) => parseSimWebhook(await keyP, raw, header, at),

    async complete(providerRef, outcome): Promise<SignedWebhook> {
      const r = must(providerRef);
      const s = r.payment.state;
      // A canceled payment may still be captured: the gateway raced our cancel (late success).
      if (s !== "pending" && s !== "canceled") throw new Error(`payment already ${s}`);
      if (outcome === "decline") {
        r.payment.state = "failed";
        return emit("payment.failed", r, { failureCode: "declined" });
      }
      capture(r);
      const card =
        r.payment.method === "card_online"
          ? { brand: "VISA", last4: "4242", authCode: sixDigits() }
          : undefined;
      return emit("payment.succeeded", r, card ? { card } : {});
    },

    async expire(providerRef): Promise<SignedWebhook> {
      const r = must(providerRef);
      if (r.payment.state !== "pending") throw new Error(`payment already ${r.payment.state}`);
      r.payment.state = "canceled";
      return emit("payment.canceled", r, { failureCode: "expired" });
    },

    async redeliver(eventId): Promise<SignedWebhook> {
      const body = events.get(eventId);
      if (!body) throw new Error("unknown event");
      return sign(body);
    },

    payment: (providerRef) => {
      const r = byRef.get(providerRef);
      return r ? { ...r.payment } : undefined;
    },
    ledger: () => entries.slice(),
  };
}
