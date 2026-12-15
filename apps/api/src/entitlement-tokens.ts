import { fromBase64url, publicKeyFrom, toBase64url } from "@wise-biz/crypto";
import { createTokenIssuer } from "@wise-biz/module-billing";

import type { TokenIssuer } from "@wise-biz/module-billing";
import type pg from "pg";

/**
 * The entitlement token issuer (ADR 0040), or undefined when no signing key is set (dev only: production refuses to
 * start without one, see assertProductionEnv). The private key is decoded here and goes nowhere else: not logged,
 * not in errors, not exposed by any route.
 */
export function entitlementTokens(
  env: {
    ENTITLEMENT_SIGNING_KEY?: string | undefined;
    ENTITLEMENT_KEY_ID?: string | undefined;
    ENTITLEMENT_EXTRA_PUBLIC_KEYS?: string | undefined;
  },
  pool: pg.Pool,
): TokenIssuer | undefined {
  if (env.ENTITLEMENT_SIGNING_KEY === undefined) return undefined;
  const secretKey = fromBase64url(env.ENTITLEMENT_SIGNING_KEY);
  const extra = Object.fromEntries(
    (env.ENTITLEMENT_EXTRA_PUBLIC_KEYS?.split(",") ?? []).map(
      (p) => p.split(":") as [string, string],
    ),
  );
  return createTokenIssuer({
    pool,
    clock: { now: () => Date.now() },
    signer: { kid: env.ENTITLEMENT_KEY_ID ?? "k1", secretKey },
    publicKey: toBase64url(publicKeyFrom(secretKey)),
    extraPublicKeys: extra,
  });
}
