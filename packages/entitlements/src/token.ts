import { fromBase64url, fromUtf8, sign, toBase64url, utf8, verify } from "@wise-biz/crypto";

import type { Limit, ResolvedEntitlements } from "./resolve.ts";

/**
 * The signed entitlement token (ADR 0040): `kid.payload.signature`, payload and signature base64url. The signature
 * covers `wb-ent-v1.kid.payload` (domain separated: no other signed thing in the system can be replayed as a token).
 * `keys` is the server's trusted public key set; a device that verified the token adopts it, so a rotation reaches
 * devices through a token signed by a key they already trust.
 */
export interface TokenClaims {
  readonly v: 1;
  readonly tid: string;
  /** `billing.subscriptions.entitlements_version` at mint time. */
  readonly ver: number;
  readonly status: string;
  readonly state: ResolvedEntitlements["state"];
  /** Epoch seconds. */
  readonly iat: number;
  readonly exp: number;
  readonly feat: Readonly<Record<string, { on: boolean; lim?: Limit }>>;
  /** kid -> raw 32-byte Ed25519 public key, base64url. */
  readonly keys: Readonly<Record<string, string>>;
}

export const TOKEN_TTL_SECONDS = 7 * 24 * 3600;
const PREFIX = "wb-ent-v1.";

export interface TokenSigner {
  readonly kid: string;
  /** Raw 32-byte Ed25519 secret. Never log it. */
  readonly secretKey: Uint8Array;
}

export function mintToken(
  signer: TokenSigner,
  input: Omit<TokenClaims, "v" | "iat" | "exp" | "feat"> & {
    resolved: ResolvedEntitlements;
    nowMs: number;
    ttlSeconds?: number;
  },
): { token: string; claims: TokenClaims } {
  const { resolved, nowMs, ttlSeconds, ...rest } = input;
  const iat = Math.floor(nowMs / 1000);
  const feat: Record<string, { on: boolean; lim?: Limit }> = {};
  for (const [k, e] of resolved.features)
    feat[k] = e.limit === undefined ? { on: e.enabled } : { on: e.enabled, lim: e.limit };
  const claims: TokenClaims = {
    v: 1,
    ...rest,
    iat,
    exp: iat + (ttlSeconds ?? TOKEN_TTL_SECONDS),
    feat,
  };
  const payload = toBase64url(utf8(JSON.stringify(claims)));
  const sig = sign(`${PREFIX}${signer.kid}.${payload}`, signer.secretKey);
  return { token: `${signer.kid}.${payload}.${toBase64url(sig)}`, claims };
}

export type VerifyFailure = "malformed" | "unknown_kid" | "bad_signature" | "wrong_tenant";
export type Verified = { ok: true; claims: TokenClaims } | { ok: false; reason: VerifyFailure };

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function parseClaims(raw: string): TokenClaims | undefined {
  const o: unknown = JSON.parse(raw);
  if (!isRecord(o) || o.v !== 1) return undefined;
  const { tid, ver, status, state, iat, exp, feat, keys } = o;
  if (
    typeof tid !== "string" ||
    typeof ver !== "number" ||
    typeof status !== "string" ||
    typeof state !== "string" ||
    typeof iat !== "number" ||
    typeof exp !== "number" ||
    !isRecord(feat) ||
    !isRecord(keys)
  )
    return undefined;
  return o as unknown as TokenClaims;
}

/**
 * Checks the signature with the key named by `kid` from `trusted` (kid -> public key, base64url), then that the token
 * belongs to `tenantId`. Expiry is NOT judged here: an expired token still proves who the tenant was; see `shiftGate`.
 * Never throws.
 */
export function verifyToken(
  token: string,
  trusted: Readonly<Record<string, string>>,
  tenantId: string,
): Verified {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed" };
    const [kid = "", payload = "", sig = ""] = parts;
    const key = Object.hasOwn(trusted, kid) ? trusted[kid] : undefined;
    if (key === undefined) return { ok: false, reason: "unknown_kid" };
    if (!verify(fromBase64url(sig), `${PREFIX}${kid}.${payload}`, fromBase64url(key)))
      return { ok: false, reason: "bad_signature" };
    const claims = parseClaims(fromUtf8(fromBase64url(payload)));
    if (claims === undefined) return { ok: false, reason: "malformed" };
    if (claims.tid !== tenantId) return { ok: false, reason: "wrong_tenant" };
    return { ok: true, claims };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}

export type ShiftBlock = "missing" | "expired" | "suspended";

/** Why a terminal may not OPEN a shift now (undefined = may). An open shift never consults this. */
export function shiftGate(claims: TokenClaims | undefined, nowMs: number): ShiftBlock | undefined {
  if (claims === undefined) return "missing";
  if (nowMs >= claims.exp * 1000) return "expired";
  return claims.state === "suspended" ? "suspended" : undefined;
}

/** Whether the device shows a feature. A feature the token does not name is off. */
export const featureOn = (claims: TokenClaims | undefined, key: string): boolean =>
  claims !== undefined && Object.hasOwn(claims.feat, key) && claims.feat[key]?.on === true;
