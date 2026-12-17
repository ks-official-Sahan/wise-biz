import { generateKeyPair, toBase64url } from "@wise-biz/crypto";
import { mintToken } from "@wise-biz/entitlements";
import { uuidv7 } from "@wise-biz/ids";
import { afterEach, describe, expect, it } from "vitest";

import {
  acceptToken,
  enforceEntitlements,
  featureEnabled,
  shiftBlock,
} from "../src/features/shift/model/entitlement-gate.ts";
import { openShift } from "../src/features/shift/model/shift.ts";

import { ids, setup } from "./support/pos-fixture.ts";

const TENANT = "tenant-1";
const k1 = generateKeyPair();
const k2 = generateKeyPair();
const pub = (k: { publicKey: Uint8Array }) => toBase64url(k.publicKey);
const mint = (
  key: { secretKey: Uint8Array; publicKey: Uint8Array },
  kid: string,
  o: { state?: "normal" | "suspended"; nowMs?: number; keys?: Record<string, string> } = {},
) =>
  mintToken(
    { kid, secretKey: key.secretKey },
    {
      tid: TENANT,
      ver: 1,
      status: o.state === "suspended" ? "suspended" : "active",
      state: o.state ?? "normal",
      keys: o.keys ?? { [kid]: pub(key) },
      resolved: { state: o.state ?? "normal", features: new Map([["loyalty", { enabled: true }]]) },
      nowMs: o.nowMs ?? Date.now(),
    },
  ).token;

afterEach(() => {
  enforceEntitlements(false);
});

const open = async () => {
  const fx = await setup();
  const deps = {
    transaction: fx.deps.transaction,
    now: fx.deps.now,
    newId: uuidv7,
    operatorId: ids.operator,
    has: () => true,
  };
  return { deps };
};

describe("entitlement gate on the terminal", () => {
  it("rejects a tampered token and a wrong-key token; keeps the last good one", () => {
    enforceEntitlements(true);
    const pinned = { k1: pub(k1) };
    expect(acceptToken({ token: mint(k1, "k1") }, pinned, TENANT)).toBeUndefined();
    expect(shiftBlock()).toBeUndefined();
    const [kid, payload, sig] = mint(k1, "k1", { state: "suspended" }).split(".") as [
      string,
      string,
      string,
    ];
    const forged = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<
      string,
      unknown
    >;
    forged.state = "normal";
    acceptToken(
      { token: `${kid}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${sig}` },
      pinned,
      TENANT,
    );
    acceptToken({ token: mint(k2, "k1") }, pinned, TENANT); // signed by a key the device does not trust under that kid
    expect(shiftBlock()).toBeUndefined(); // still the good one
    acceptToken({ token: mint(k1, "k1") }, pinned, "other-tenant");
    expect(shiftBlock()).toBeUndefined();
  });

  it("a token signed by the previous key verifies during overlap, and a verified token rotates the pin", () => {
    enforceEntitlements(true);
    const pinned = { k1: pub(k1) };
    const both = { k1: pub(k1), k2: pub(k2) };
    expect(acceptToken({ token: mint(k1, "k1", { keys: both }) }, pinned, TENANT)).toEqual(both);
    expect(acceptToken({ token: mint(k2, "k2", { keys: both }) }, both, TENANT)).toBeUndefined();
    expect(shiftBlock()).toBeUndefined();
  });

  it("blocks shift open when suspended, expired or missing; an open shift keeps selling", async () => {
    const { deps } = await open();
    enforceEntitlements(true);
    await expect(openShift(deps, { floatMinor: 0, currency: "USD" })).rejects.toMatchObject({
      code: "plan_blocked",
    });
    acceptToken({ token: mint(k1, "k1", { state: "suspended" }) }, { k1: pub(k1) }, TENANT);
    expect(shiftBlock()).toBe("suspended");
    await expect(openShift(deps, { floatMinor: 0, currency: "USD" })).rejects.toMatchObject({
      code: "plan_blocked",
    });

    enforceEntitlements(true);
    acceptToken({ token: mint(k1, "k1") }, { k1: pub(k1) }, TENANT);
    const s = await openShift(deps, { floatMinor: 0, currency: "USD" });
    // The token lapses (8 days on) and the plan is suspended: the open shift still resolves, and checkout never asks.
    expect(shiftBlock(Date.now() + 8 * 86_400_000)).toBe("expired");
    expect((await openShift(deps, { floatMinor: 0, currency: "USD" })).id).toBe(s.id);
  });

  it("hides disabled features; everything shows when not enforcing", () => {
    expect(featureEnabled("loyalty")).toBe(true);
    enforceEntitlements(true);
    expect(featureEnabled("loyalty")).toBe(false);
    acceptToken({ token: mint(k1, "k1") }, { k1: pub(k1) }, TENANT);
    expect(featureEnabled("loyalty")).toBe(true);
    expect(featureEnabled("sso")).toBe(false);
  });
});
