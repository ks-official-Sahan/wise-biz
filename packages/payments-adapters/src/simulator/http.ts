/**
 * HTTP face of the in-memory simulator, plus the signing helpers both faces share. The API process owns the simulator
 * state; other processes (the worker) reach it through `createSimulatorClient`. Fetch API only (universal runtime).
 * shortcut: the request signature covers method, route and body but there is no nonce; the 300 s window allows replay
 * of an identical call (every route is idempotent). Dev/test only.
 */
import { WebhookSignatureError } from "../gateway.ts";

import type {
  GatewayAdapter,
  GatewayCard,
  GatewayCreate,
  GatewayCreated,
  GatewayEvent,
  GatewayEventType,
  GatewayMethod,
  GatewayRefund,
  GatewayRefundResult,
  SettlementLine,
} from "../gateway.ts";
import type { Simulator } from "./types.ts";

export const SIMULATOR_SIGNATURE_HEADER = "wb-sim-signature";
export const SIMULATOR_REQUEST_HEADER = "wb-sim-request";
const TOLERANCE_SECONDS = 300;
const EVENT_TYPES: ReadonlySet<string> = new Set<GatewayEventType>([
  "payment.pending",
  "payment.succeeded",
  "payment.failed",
  "payment.canceled",
  "refund.succeeded",
  "refund.failed",
]);

type Key = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

export const enc = new TextEncoder();
const dec = new TextDecoder();
const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string): Uint8Array =>
  Uint8Array.from(s.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

/**
 * HMAC key for one purpose, derived from the shared secret with HKDF-SHA-256 (info = purpose). A webhook signature
 * never verifies as a worker request, and the reverse, though both come from one env var.
 */
export async function importKey(secret: string, purpose: "webhook" | "request"): Promise<Key> {
  const base = await globalThis.crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: enc.encode(`wb-sim-${purpose}`),
    },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** Signed bytes: `${t}.` + prefix + body. Webhooks use an empty prefix; requests use `${method} ${route}.`. */
function signedPayload(t: string, prefix: string, body: Uint8Array): Uint8Array {
  const head = enc.encode(`${t}.${prefix}`);
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

/** Header value `t=<sec>,v1=<hex hmac>`. */
export async function signHeader(
  key: Key,
  t: string,
  prefix: string,
  body: Uint8Array,
): Promise<string> {
  const mac = new Uint8Array(
    await globalThis.crypto.subtle.sign("HMAC", key, signedPayload(t, prefix, body)),
  );
  return `t=${t},v1=${hex(mac)}`;
}

/** True when the header is well formed, inside the 300 s window, and the HMAC verifies (constant time). */
async function verifyHeader(
  key: Key,
  value: string | undefined | null,
  prefix: string,
  body: Uint8Array,
  now: Date,
): Promise<boolean> {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(value ?? "");
  if (!m) return false;
  const t = m[1] ?? "";
  if (Math.abs(now.getTime() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;
  return globalThis.crypto.subtle.verify(
    "HMAC",
    key,
    unhex(m[2] ?? ""),
    signedPayload(t, prefix, body),
  );
}

interface Wire {
  providerRef?: unknown;
  amountMinor?: unknown;
  currency?: unknown;
  occurredAt?: unknown;
  refundRef?: unknown;
  card?: unknown;
  failureCode?: unknown;
}

/** Verify first, then parse. Throws `WebhookSignatureError` for every failure. Shared by sim and client. */
export async function parseSimWebhook(
  key: Key,
  raw: Uint8Array,
  header: (name: string) => string | undefined,
  now: Date,
): Promise<GatewayEvent> {
  const fail = (): never => {
    throw new WebhookSignatureError();
  };
  if (!(await verifyHeader(key, header(SIMULATOR_SIGNATURE_HEADER), "", raw, now))) fail();
  let j: unknown;
  try {
    j = JSON.parse(dec.decode(raw));
  } catch {
    return fail();
  }
  const o = j as { id?: unknown; type?: unknown; data?: Wire | null };
  const d = o.data;
  const occurredAt = new Date(String(d?.occurredAt));
  if (
    typeof o.id !== "string" ||
    typeof o.type !== "string" ||
    !EVENT_TYPES.has(o.type) ||
    !d ||
    typeof d.providerRef !== "string" ||
    typeof d.currency !== "string" ||
    !/^[A-Z]{3}$/.test(d.currency) ||
    typeof d.amountMinor !== "number" ||
    !Number.isSafeInteger(d.amountMinor) ||
    d.amountMinor <= 0 ||
    Number.isNaN(occurredAt.getTime())
  ) {
    return fail();
  }
  const c = d.card as Partial<GatewayCard> | undefined;
  const card =
    c &&
    typeof c.brand === "string" &&
    typeof c.last4 === "string" &&
    typeof c.authCode === "string"
      ? { brand: c.brand, last4: c.last4, authCode: c.authCode }
      : undefined;
  return {
    id: o.id,
    type: o.type as GatewayEventType,
    providerRef: d.providerRef,
    amountMinor: d.amountMinor,
    currency: d.currency,
    occurredAt,
    refundRef: typeof d.refundRef === "string" ? d.refundRef : undefined,
    card,
    failureCode: typeof d.failureCode === "string" ? d.failureCode : undefined,
  };
}

/** `/api/...` tail of a URL path; the part before it is the mount prefix and is ignored. */
const routeOf = (url: string): string => /\/api\/.*$/.exec(new URL(url).pathname)?.[0] ?? "";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Body = Partial<Record<keyof GatewayCreate | keyof GatewayRefund, unknown>>;

class BadRequest extends Error {}

const METHODS: ReadonlySet<string> = new Set<GatewayMethod>(["card_online", "qr"]);
const str = (v: unknown): string => {
  if (typeof v !== "string") throw new BadRequest("invalid body");
  return v;
};
const num = (v: unknown): number => {
  if (typeof v !== "number") throw new BadRequest("invalid body");
  return v;
};

function parseCreate(o: Body): GatewayCreate {
  const expiresAt = new Date(str(o.expiresAt));
  const method = str(o.method);
  if (Number.isNaN(expiresAt.getTime()) || !METHODS.has(method))
    throw new BadRequest("invalid body");
  return {
    intentId: str(o.intentId),
    amountMinor: num(o.amountMinor),
    currency: str(o.currency),
    method: method as GatewayMethod,
    returnUrl: typeof o.returnUrl === "string" ? o.returnUrl : undefined,
    expiresAt,
    idempotencyKey: str(o.idempotencyKey),
  };
}

function parseRefund(o: Body): GatewayRefund {
  return {
    providerRef: str(o.providerRef),
    amountMinor: num(o.amountMinor),
    currency: str(o.currency),
    idempotencyKey: str(o.idempotencyKey),
  };
}

/** Serves the simulator over HTTP for the worker process. 401 bad signature, 404 route, 400 input, 409 gateway. */
export function simulatorHandler(
  sim: Simulator,
  secret: string,
): (req: Request) => Promise<Response> {
  const keyP = importKey(secret, "request");
  return async (req) => {
    const route = routeOf(req.url);
    const raw = new Uint8Array(await req.arrayBuffer());
    const ok = await verifyHeader(
      await keyP,
      req.headers.get(SIMULATOR_REQUEST_HEADER),
      `${req.method} ${route}.`,
      raw,
      new Date(),
    );
    if (!ok) return json(401, { error: "unauthorized" });
    if (req.method !== "POST") return json(404, { error: "not found" });
    const cancel = /^\/api\/intents\/([^/]+)\/cancel$/.exec(route);
    try {
      if (route === "/api/intents" || route === "/api/refunds") {
        let o: unknown;
        try {
          o = JSON.parse(dec.decode(raw));
        } catch {
          throw new BadRequest("invalid body");
        }
        if (typeof o !== "object" || o === null) throw new BadRequest("invalid body");
        const rec = o as Body;
        return json(
          200,
          route === "/api/intents"
            ? await sim.createIntent(parseCreate(rec))
            : await sim.refund(parseRefund(rec)),
        );
      }
      if (route === "/api/settlements") {
        let o: { from?: unknown; to?: unknown } | null;
        try {
          o = JSON.parse(dec.decode(raw)) as typeof o;
        } catch {
          throw new BadRequest("invalid body");
        }
        const from = new Date(str(o?.from));
        const to = new Date(str(o?.to));
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()))
          throw new BadRequest("invalid body");
        return json(
          200,
          (await sim.settlements(from, to)).map((l) => ({
            ...l,
            settledAt: l.settledAt.toISOString(),
          })),
        );
      }
      if (cancel) {
        await sim.cancel(decodeURIComponent(cancel[1] ?? ""));
        return new Response(null, { status: 204 });
      }
      return json(404, { error: "not found" });
    } catch (e) {
      if (e instanceof BadRequest || e instanceof RangeError)
        return json(400, { error: "invalid request" });
      return json(409, { error: "gateway rejected request" });
    }
  };
}

export interface SimulatorClientOptions {
  readonly secret: string;
  /** Mount URL of the handler, e.g. `http://localhost:3001/v1/payments/sim`; `/api/...` is appended. */
  readonly apiUrl: string;
  readonly fetch?: ((req: Request) => Promise<Response>) | undefined;
  readonly clock?: (() => Date) | undefined;
}

/** `GatewayAdapter` for a process that does not hold the simulator state; calls go to `simulatorHandler`. */
export function createSimulatorClient(opts: SimulatorClientOptions): GatewayAdapter {
  const keyP = importKey(opts.secret, "request");
  const webhookKeyP = importKey(opts.secret, "webhook");
  const now = opts.clock ?? (() => new Date());
  const doFetch = opts.fetch ?? ((r: Request) => globalThis.fetch(r));
  const base = opts.apiUrl.replace(/\/+$/, "");

  async function call(route: string, payload?: unknown): Promise<Response> {
    const body = enc.encode(payload === undefined ? "" : JSON.stringify(payload));
    const t = String(Math.floor(now().getTime() / 1000));
    const sig = await signHeader(await keyP, t, `POST ${route}.`, body);
    const res = await doFetch(
      new Request(`${base}${route}`, {
        method: "POST",
        headers: { [SIMULATOR_REQUEST_HEADER]: sig, "content-type": "application/json" },
        body,
      }),
    );
    if (!res.ok) throw new Error(`simulator gateway error ${String(res.status)}`);
    return res;
  }

  return {
    provider: "simulator",
    capabilities: {
      methods: ["card_online", "qr"],
      refunds: true,
      partialRefunds: true,
      currencies: ["*"],
    },
    createIntent: async (input) =>
      (await (
        await call("/api/intents", { ...input, expiresAt: input.expiresAt.toISOString() })
      ).json()) as GatewayCreated,
    cancel: async (providerRef) => {
      await call(`/api/intents/${encodeURIComponent(providerRef)}/cancel`);
    },
    refund: async (input) =>
      (await (await call("/api/refunds", input)).json()) as GatewayRefundResult,
    settlements: async (from, to) =>
      (
        (await (
          await call("/api/settlements", { from: from.toISOString(), to: to.toISOString() })
        ).json()) as (Omit<SettlementLine, "settledAt"> & { settledAt: string })[]
      ).map((l) => ({ ...l, settledAt: new Date(l.settledAt) })),
    parseWebhook: async (raw, header, at) => parseSimWebhook(await webhookKeyP, raw, header, at),
  };
}
