import { mintToken, resolveEntitlements } from "@wise-biz/entitlements";

import { load } from "./entitlement-store.ts";

import type { TokenSigner } from "@wise-biz/entitlements";
import type pg from "pg";

/** What apps/api hands the sync module: a fresh signed token for one tenant, and the public keys devices trust. */
export interface TokenIssuer {
  /** Mint from the database now (no cache: a device pulling after a nudge must see the change). */
  issue(tenantId: string): Promise<{ token: string; version: number }>;
  /** kid -> public key (base64url): the signing key plus the extra (previous or next) keys. */
  readonly publicKeys: Readonly<Record<string, string>>;
}

export function createTokenIssuer(opts: {
  pool: pg.Pool;
  clock: { now(): number };
  signer: TokenSigner;
  /** The signing key's own public half. */
  publicKey: string;
  /** Other kids devices should trust: the previous key until its tokens expire, or the next one before it signs. */
  extraPublicKeys?: Readonly<Record<string, string>>;
}): TokenIssuer {
  const publicKeys = { ...opts.extraPublicKeys, [opts.signer.kid]: opts.publicKey };
  return {
    publicKeys,
    async issue(tenantId) {
      const inputs = await load(opts.pool, tenantId);
      const now = opts.clock.now();
      const resolved = resolveEntitlements({
        planFeatures: inputs.planFeatures,
        grants: inputs.grants,
        status: inputs.status,
        now,
      });
      const { token } = mintToken(opts.signer, {
        tid: tenantId,
        ver: inputs.version,
        status: inputs.status,
        state: resolved.state,
        keys: publicKeys,
        resolved,
        nowMs: now,
      });
      return { token, version: inputs.version };
    },
  };
}
