/**
 * Pure logic of the Kafka soak load signer (docs/runbooks/kafka-soak.md, issue #58): the staging guard, the sale
 * command, the per-device hash chain and the request signature. Staging only. No key is ever logged.
 *
 * Imports use the workspace sources by relative path: the repository root does not depend on the @wise-biz packages.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { sign } from "../../packages/crypto/src/index.ts";
import { signRequest } from "../../packages/http-signatures/src/index.ts";
import { uuidv7 } from "../../packages/ids/src/index.ts";
import { ENGINE_VERSION } from "../../packages/pricing-engine/src/types.ts";
import { commandHash, fromBase64, toBase64 } from "../../packages/sync/src/chain.ts";

import type { Server } from "node:http";

/** The seeded price and tax rate. A sale is 2 units: the server re-prices it and flags any difference. */
export const PRICE_MINOR = 500;
export const TAX_BPS = 1000;
const QTY = 2;
const SUBTOTAL_MINOR = PRICE_MINOR * QTY;
const TAX_MINOR = (SUBTOTAL_MINOR * TAX_BPS) / 10_000;
const TOTAL_MINOR = SUBTOTAL_MINOR + TAX_MINOR;
const PATH = "/v1/sync/commands";

/** The next command of a device: its sequence number and the hash of the one before. */
export interface Head {
  readonly seq: number;
  readonly prevHash: string;
}

export interface SoakDevice extends Head {
  readonly deviceId: string;
  readonly branchId: string;
  readonly locationId: string;
  readonly shiftId: string;
  /** Ed25519 secret key, base64. */
  readonly secretKey: string;
}

export interface SoakKeys {
  readonly tenantId: string;
  readonly operatorId: string;
  readonly priceListId: string;
  readonly policyVersion: number;
  readonly variantIds: readonly string[];
  /** Index = k6 VU - 1. */
  readonly devices: readonly SoakDevice[];
}

export interface SignedRequest {
  readonly headers: Record<string, string>;
  readonly body: string;
}

export type Signer = (vu: number, acked?: boolean) => SignedRequest;

/** `SENTRY_ENVIRONMENT` is the only value that tells staging from production (NODE_ENV is production in both). */
export function assertStaging(env: Readonly<Record<string, string | undefined>>): void {
  if (env.SENTRY_ENVIRONMENT !== "staging") {
    throw new Error("the soak tools run only with SENTRY_ENVIRONMENT=staging");
  }
}

/** Hashes and signs one command at `head`, and returns the head that follows it. */
export function chained(
  type: string,
  body: Readonly<Record<string, unknown>>,
  head: Head,
  secretKey: Uint8Array,
) {
  const hash = commandHash(type, head.seq, body, fromBase64(head.prevHash));
  const meta = {
    deviceSeq: head.seq,
    prevHash: head.prevHash,
    hash: toBase64(hash),
    signature: toBase64(sign(hash, secretKey)),
  };
  return {
    command: { type, body: { ...body, meta } },
    head: { seq: head.seq + 1, prevHash: meta.hash },
  };
}

function sale(keys: SoakKeys, device: SoakDevice, seq: number, vu: number) {
  const variantId = keys.variantIds[(vu + seq) % keys.variantIds.length];
  const completedAt = new Date().toISOString();
  return {
    id: uuidv7(),
    shiftId: device.shiftId,
    operatorId: keys.operatorId,
    saleNo: seq,
    currency: "LKR",
    businessDate: completedAt.slice(0, 10),
    completedAt,
    priceListId: keys.priceListId,
    priceListVersion: 1,
    engineVersion: ENGINE_VERSION,
    policyVersion: keys.policyVersion,
    promotionIds: [],
    lines: [
      {
        variantId,
        name: "Soak item",
        sku: "SOAK",
        locationId: device.locationId,
        qty: String(QTY),
        unitPriceMinor: PRICE_MINOR,
        priceSource: "list",
        discountMinor: 0,
        taxMinor: TAX_MINOR,
        totalMinor: TOTAL_MINOR,
      },
    ],
    tenders: [{ id: uuidv7(), kind: "cash", amountMinor: TOTAL_MINOR }],
    subtotalMinor: SUBTOTAL_MINOR,
    discountMinor: 0,
    feeMinor: 0,
    taxMinor: TAX_MINOR,
    totalMinor: TOTAL_MINOR,
    cashRoundingMinor: 0,
    payableMinor: TOTAL_MINOR,
  };
}

interface ChainState extends Head {
  /** The last request body, kept until the next one: resent as it is when the caller saw no answer. */
  readonly body?: string;
}

/**
 * One hash chain per VU. Everything here is synchronous, so two requests can never read the same head.
 * With `stateDir`, each head is on disk before the request leaves: a restarted signer continues the chain
 * (a stale head would be CHAIN_BROKEN, which suspends the device).
 */
export function createSigner(keys: SoakKeys, stateDir?: string): Signer {
  if (stateDir !== undefined) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const states = new Map<string, ChainState>();
  const load = (device: SoakDevice): ChainState => {
    if (stateDir !== undefined) {
      try {
        return JSON.parse(readFileSync(join(stateDir, device.deviceId), "utf8")) as ChainState;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    return { seq: device.seq, prevHash: device.prevHash };
  };
  const save = (deviceId: string, state: ChainState): void => {
    states.set(deviceId, state);
    if (stateDir === undefined) return;
    const file = join(stateDir, deviceId);
    writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };

  return (vu, acked = true) => {
    const device = Number.isInteger(vu) ? keys.devices[vu - 1] : undefined;
    if (device === undefined) {
      throw new RangeError(`vu must be 1..${String(keys.devices.length)} (one device each)`);
    }
    const secretKey = fromBase64(device.secretKey);
    const state = states.get(device.deviceId) ?? load(device);
    let body = acked ? undefined : state.body;
    if (body === undefined) {
      const next = chained("complete_sale", sale(keys, device, state.seq, vu), state, secretKey);
      body = JSON.stringify({ commands: [next.command] });
      save(device.deviceId, { ...next.head, body });
    }
    const signed = signRequest({
      method: "POST",
      path: PATH,
      body,
      deviceId: device.deviceId,
      secretKey,
    });
    return { headers: { ...signed, "content-type": "application/json" }, body };
  };
}

/** `POST /sign {"vu","iter","acked"}` -> `{"headers","body"}`. No authentication: keep it on the loopback. */
export function createSignerServer(
  env: Readonly<Record<string, string | undefined>>,
  signer: Signer,
): Server {
  assertStaging(env);
  return createServer((req, res) => {
    const reply = (status: number, value: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method !== "POST" || req.url !== "/sign") {
      reply(404, { error: "not found" });
      return;
    }
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
      if (raw.length > 1024) req.destroy();
    });
    req.on("end", () => {
      try {
        const { vu, acked } = JSON.parse(raw) as { vu?: unknown; acked?: unknown };
        reply(200, signer(Number(vu), acked !== false));
      } catch (e) {
        // Messages here are about the request or the state files; none carries key material.
        const bad = e instanceof RangeError || e instanceof SyntaxError;
        reply(bad ? 400 : 500, { error: e instanceof Error ? e.message : "sign failed" });
      }
    });
  });
}
