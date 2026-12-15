# 0040. A dedicated server key signs the entitlement token

Status: Accepted
Date: 2026-12-15

## Context

Devices hide features from the entitlement token and work offline for up to 7 days, so they must be able to verify the token without the server. Until now only devices sign anything (ADR 0015); the server has no signing key. A tampered token must not unlock features on a device. The server never trusts a device's view and re-checks every write.

## Decision

- The server signs entitlement tokens with a **dedicated Ed25519 key** (`@wise-biz/crypto`), used for nothing else.
- The token carries the key id (`kid`). Devices receive the active public keys at enrollment and on every sync.
- Rotation overlaps: the new public key ships before the server signs with it, and the old one stays trusted until every token it signed has expired (7 days).
- The private key is a secret parameter, never logged, and never in fixtures.
- The token holds the tenant id, effective entitlements, subscription status, version and `exp` (7 days). A device blocks shift open when the status is `suspended` or the token has expired. Checkout of an open shift never waits on it.
- A `billing.entitlements.changed` event nudges devices over the realtime channel (ADR 0035) to pull a new token. Expiry is the backstop.

## Considered options

- Reusing an HTTP-signature or session key: rejected, because rotating one would break the other.
- Unsigned token over TLS: rejected, because a device's local store could be edited to unlock features offline.
