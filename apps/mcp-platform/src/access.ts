import { createLocalJWKSet, createRemoteJWKSet, errors, jwtVerify } from "jose";

import type { NetworkGate } from "./app.ts";
import type { JWTVerifyGetKey } from "jose";

export interface AccessGateOptions {
  /** The team's Access domain: the issuer of its assertions, and where their keys are published. */
  teamDomain: string;
  /** The AUD tag of the Access application in front of this server. */
  audience: string;
  logger: {
    warn(o: Record<string, unknown>, msg: string): void;
    error(o: Record<string, unknown>, msg: string): void;
  };
}

class KeysUnavailable extends Error {
  override name = "AccessKeysUnavailable";
}

/** The download worked and the answer is about the token, not the endpoint. */
const isTokenFault = (err: unknown) =>
  err instanceof errors.JWKSNoMatchingKey ||
  err instanceof errors.JWKSMultipleMatchingKeys ||
  err instanceof errors.JOSENotSupported;

/**
 * Lets a request through only with a Cloudflare Access assertion for this application (ADR 0053). The token and its
 * claims are never logged: only jose's error code.
 */
export function createAccessGate(o: AccessGateOptions): NetworkGate {
  // jose caches the keys for 10 minutes and, for an unknown kid, downloads again at most every 30 seconds.
  const remote = createRemoteJWKSet(new URL(`${o.teamDomain}/cdn-cgi/access/certs`));
  const keys: JWTVerifyGetKey = async (header, token) => {
    try {
      return await remote(header, token);
    } catch (err) {
      if (isTokenFault(err)) throw err;
      // The download failed. The last good set still verifies; a key it lacks cannot be judged.
      const cached = remote.jwks();
      if (cached) {
        try {
          return await createLocalJWKSet(cached)(header, token);
        } catch {
          // Not in the last good set.
        }
      }
      throw new KeysUnavailable();
    }
  };

  return async (req) => {
    const token = req.headers.get("cf-access-jwt-assertion");
    if (!token) return new Response(null, { status: 404 });
    try {
      await jwtVerify(token, keys, {
        algorithms: ["RS256"],
        issuer: o.teamDomain,
        audience: o.audience,
        requiredClaims: ["exp"],
        clockTolerance: 30,
      });
      return null;
    } catch (err) {
      if (err instanceof KeysUnavailable) {
        o.logger.error({ errorClass: err.name }, "access keys unavailable");
        return new Response(null, { status: 503 });
      }
      o.logger.warn(
        { reason: err instanceof errors.JOSEError ? err.code : "unknown" },
        "access assertion refused",
      );
      return new Response(null, { status: 404 });
    }
  };
}
