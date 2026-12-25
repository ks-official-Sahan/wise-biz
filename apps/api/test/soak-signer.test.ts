import { generateKeyPair } from "@wise-biz/crypto";
import { uuidv7 } from "@wise-biz/ids";
import { afterEach, describe, expect, it } from "vitest";

import {
  commandHash,
  fromBase64,
  GENESIS_HASH,
  toBase64,
} from "../../../packages/sync/src/chain.ts";
import { seedSoak } from "../../../scripts/load/soak-seed.mts";
import {
  assertStaging,
  createSigner,
  createSignerServer,
} from "../../../scripts/load/soak-signer-core.mts";

import type { SoakKeys } from "../../../scripts/load/soak-signer-core.mts";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const keys = (devices: number): SoakKeys => ({
  tenantId: uuidv7(),
  operatorId: uuidv7(),
  priceListId: uuidv7(),
  policyVersion: 1,
  variantIds: [uuidv7(), uuidv7()],
  devices: Array.from({ length: devices }, () => ({
    deviceId: uuidv7(),
    branchId: uuidv7(),
    locationId: uuidv7(),
    shiftId: uuidv7(),
    secretKey: toBase64(generateKeyPair().secretKey),
    seq: 1,
    prevHash: toBase64(GENESIS_HASH),
  })),
});

interface Command {
  type: string;
  body: Record<string, unknown> & { meta: { deviceSeq: number; prevHash: string; hash: string } };
}
const command = (signed: { body: string }): Command => {
  const first = (JSON.parse(signed.body) as { commands: Command[] }).commands[0];
  if (first === undefined) throw new Error("no command");
  return first;
};

describe("staging guard", () => {
  it.each([undefined, "", "production", "test", "Staging"])("refuses %j", (value) => {
    expect(() => {
      assertStaging({ SENTRY_ENVIRONMENT: value, NODE_ENV: "production" });
    }).toThrow(/staging/);
  });
  it("accepts staging", () => {
    expect(() => {
      assertStaging({ SENTRY_ENVIRONMENT: "staging" });
    }).not.toThrow();
  });
  it("the signer refuses to serve", () => {
    expect(() =>
      createSignerServer({ SENTRY_ENVIRONMENT: "production" }, createSigner(keys(1))),
    ).toThrow(/staging/);
  });
  it("the seed refuses before it touches the database", async () => {
    await expect(
      seedSoak({
        env: { SENTRY_ENVIRONMENT: "production" },
        pool: null as never,
        workerPool: null as never,
        devices: 1,
      }),
    ).rejects.toThrow(/staging/);
  });
});

describe("signer chain", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
  });

  it("concurrent requests for one VU form one sequential chain", async () => {
    server = createSignerServer({ SENTRY_ENVIRONMENT: "staging" }, createSigner(keys(2)));
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/sign`;
    const signed = await Promise.all(
      Array.from({ length: 20 }, async (_, iter) => {
        const res = await fetch(url, { method: "POST", body: JSON.stringify({ vu: 1, iter }) });
        return (await res.json()) as { body: string };
      }),
    );
    const chain = signed.map(command).sort((a, b) => a.body.meta.deviceSeq - b.body.meta.deviceSeq);
    let prev = toBase64(GENESIS_HASH);
    for (const [i, c] of chain.entries()) {
      expect(c.body.meta.deviceSeq).toBe(i + 1);
      expect(c.body.meta.prevHash).toBe(prev);
      const hash = commandHash(c.type, i + 1, c.body, fromBase64(prev));
      expect(c.body.meta.hash).toBe(toBase64(hash));
      prev = c.body.meta.hash;
    }
  });

  it("an unacknowledged command is signed again with fresh headers, not replaced", () => {
    const sign = createSigner(keys(1));
    const first = sign(1);
    const again = sign(1, false);
    expect(again.body).toBe(first.body);
    expect(again.headers["x-wb-nonce"]).not.toBe(first.headers["x-wb-nonce"]);
    expect(command(sign(1, true)).body.meta.deviceSeq).toBe(2);
  });

  it("rejects a VU that has no device instead of sharing one", () => {
    const sign = createSigner(keys(2));
    for (const vu of [0, 3, 1.5, Number.NaN]) expect(() => sign(vu)).toThrow(/vu/);
  });
});
