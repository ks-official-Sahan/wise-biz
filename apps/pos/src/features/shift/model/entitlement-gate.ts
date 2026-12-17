import { featureOn, shiftGate, verifyToken } from "@wise-biz/entitlements";

import type { ShiftBlock, TokenClaims } from "@wise-biz/entitlements";

/**
 * The terminal's verified view of the tenant's entitlement token (ADR 0040), held in memory so the checkout path never
 * does IO for it. `trusted` keys come from the vault (pinned at enrollment), never from the synced rows alone: a
 * device-local edit of the entities table must not be able to introduce a key. Off until the controller turns it on.
 */
let enforced = false;
let claims: TokenClaims | undefined;

export function enforceEntitlements(on: boolean): void {
  enforced = on;
  claims = undefined;
}

export interface TokenRow {
  readonly token?: unknown;
  readonly keys?: unknown;
}

const asKeys = (x: unknown): Record<string, string> | undefined => {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(x)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }
  return out;
};

/**
 * Takes the synced token row. Verifies it against the pinned keys (first use: against the row's own keys, then pinned).
 * A token that fails, belongs to another tenant, or is older than the one held is ignored: the last good one stays.
 * Returns the key set to pin when it changed, else undefined.
 */
export function acceptToken(
  row: TokenRow,
  pinned: Readonly<Record<string, string>> | undefined,
  tenantId: string,
): Readonly<Record<string, string>> | undefined {
  if (typeof row.token !== "string") return undefined;
  const firstUse = pinned === undefined || Object.keys(pinned).length === 0;
  const trusted = firstUse ? asKeys(row.keys) : pinned;
  if (trusted === undefined) return undefined;
  const v = verifyToken(row.token, trusted, tenantId);
  if (!v.ok) return undefined;
  if (claims !== undefined && v.claims.iat < claims.iat) return undefined;
  claims = v.claims;
  // Rotation: the signed claims carry the server's current key set; only a verified token may change the pin.
  const next = asKeys(v.claims.keys);
  if (next === undefined) return undefined;
  const same =
    !firstUse &&
    Object.keys(next).length === Object.keys(trusted).length &&
    Object.entries(next).every(([k, p]) => trusted[k] === p);
  return same ? undefined : next;
}

/** Why a shift may not be opened now (undefined = may, or not enforcing). Open shifts never ask. */
export function shiftBlock(nowMs: number = Date.now()): ShiftBlock | undefined {
  return enforced ? shiftGate(claims, nowMs) : undefined;
}

/** Whether a feature shows on this terminal. Not enforcing: everything shows. */
export const featureEnabled = (key: string): boolean => !enforced || featureOn(claims, key);

export const SHIFT_BLOCK_COPY: Readonly<Record<ShiftBlock, string>> = {
  missing:
    "This terminal has no current plan record. Connect to the internet once to open a shift.",
  expired: "This terminal has been offline too long. Connect to the internet to open a shift.",
  suspended: "This account is suspended. Contact the owner to open a shift.",
};
