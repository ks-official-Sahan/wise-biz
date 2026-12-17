import { generateKeyPair, toBase64url } from "@wise-biz/crypto";
import { describe, expect, it } from "vitest";

import { featureOn, mintToken, shiftGate, verifyToken } from "./token.ts";

import type { ResolvedEntitlements } from "./index.ts";

const T = "t-1";
const NOW = 1_800_000_000_000;
const k1 = generateKeyPair();
const k2 = generateKeyPair();
const pub = (k: { publicKey: Uint8Array }) => toBase64url(k.publicKey);
const resolved = (state: ResolvedEntitlements["state"] = "normal"): ResolvedEntitlements => ({
  state,
  features: new Map([
    ["loyalty", { enabled: true }],
    ["users.max", { enabled: true, limit: 5 }],
    ["sso", { enabled: false }],
  ]),
});
const mint = (
  kid: string,
  key: { secretKey: Uint8Array },
  state: ResolvedEntitlements["state"] = "normal",
) =>
  mintToken(
    { kid, secretKey: key.secretKey },
    {
      tid: T,
      ver: 3,
      status: "active",
      state,
      keys: { [kid]: pub(k1) },
      resolved: resolved(state),
      nowMs: NOW,
    },
  );

describe("entitlement token", () => {
  it("verifies and carries the features", () => {
    const v = verifyToken(mint("k1", k1).token, { k1: pub(k1) }, T);
    expect(v.ok && featureOn(v.claims, "loyalty")).toBe(true);
    expect(v.ok && featureOn(v.claims, "sso")).toBe(false);
    expect(v.ok && featureOn(v.claims, "nope")).toBe(false);
  });

  it("rejects a tampered payload, a wrong key, an unknown kid, another tenant and junk", () => {
    const { token } = mint("k1", k1);
    const [kid, payload, sig] = token.split(".") as [string, string, string];
    const forged = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<
      string,
      unknown
    >;
    forged.state = "normal";
    forged.exp = 9_999_999_999;
    const tampered = `${kid}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${sig}`;
    expect(verifyToken(tampered, { k1: pub(k1) }, T)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(verifyToken(token, { k1: pub(k2) }, T)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyToken(token, { k9: pub(k1) }, T)).toEqual({ ok: false, reason: "unknown_kid" });
    expect(verifyToken(token, { k1: pub(k1) }, "t-2")).toEqual({
      ok: false,
      reason: "wrong_tenant",
    });
    expect(verifyToken(token, { __proto__: pub(k1) }, T).ok).toBe(false);
    for (const junk of ["", "a.b", "a.b.c.d", "k1.%%%.%%%"])
      expect(verifyToken(junk, { k1: pub(k1) }, T).ok).toBe(false);
  });

  it("a token signed by the previous key verifies while both keys are trusted (rotation overlap)", () => {
    const old = mint("k1", k1).token;
    const next = mint("k2", k2).token;
    const ring = { k1: pub(k1), k2: pub(k2) };
    expect(verifyToken(old, ring, T).ok).toBe(true);
    expect(verifyToken(next, ring, T).ok).toBe(true);
    expect(verifyToken(old, { k2: pub(k2) }, T).ok).toBe(false);
  });

  it("gates shift open: missing, expired, suspended; otherwise open", () => {
    const ok = mint("k1", k1);
    expect(shiftGate(undefined, NOW)).toBe("missing");
    expect(shiftGate(ok.claims, NOW + 1000)).toBeUndefined();
    expect(shiftGate(ok.claims, ok.claims.exp * 1000)).toBe("expired");
    expect(shiftGate(mint("k1", k1, "suspended").claims, NOW)).toBe("suspended");
    expect(shiftGate(mint("k1", k1, "growth_frozen").claims, NOW)).toBeUndefined();
  });
});
