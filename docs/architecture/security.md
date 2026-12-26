# Security

Baseline: OWASP ASVS L2, L3 for identity/payments/devices/MCP. Threat model reviewed per phase.

## Identity and sessions

| Actor | Auth | Session |
|---|---|---|
| Owner / manager / staff (console) | Email + password (policy from auth-kit), passkeys (WebAuthn), emailed OTP MFA, SSO (Enterprise, OIDC/SAML) | httpOnly, `Secure`, `SameSite=Strict` cookie for console; `Lax` only on the storefront where cross-site return from payment gateways is needed |
| Operator on terminal | Quick PIN (4–8 digits) **only on a registered terminal**, or full login | Device-bound session: token bound to device key (DPoP-style proof per request) |
| Customer (storefront) | Email link / OTP, optional passkey | Separate cookie name and audience |
| MCP clients | OAuth 2.1 + PKCE, scoped tokens | Short-lived access, rotating refresh |
| Machine (webhooks, integrations) | HMAC signatures / API keys (hashed at rest, scoped, rotatable) | — |

PIN rules: per-tenant unique, hashed with Argon2id + pepper, 5 tries → lockout with supervisor reset, PIN snapshot on device is a salted hash list signed by server and expiring.

### Implementation (P0-08a, ADR 0010)

- Engine: `better-auth` behind `IdentityPort` (`modules/identity`), mounted at `/v1/auth/*`. Tenancy is our own module.
- Identity tables (`identity.*`) are global, granted only to DB role `wb_identity`; `wb_app`, `wb_worker`, `wb_chainer`
  have no privileges (enforced by `rls-check`). One exception: `wb_mcp` (the Store MCP server) may read the OAuth grant columns (ADR 0049). `wb_platform_mcp` holds nothing there and checks a platform sign-in through one `SECURITY DEFINER` function (ADR 0056). Every identity row id is UUIDv7. The Store MCP tools run as `wb_store_mcp`, which holds only the grants they need (ADR 0052).
- Session cookie `__Host-wb_session`: `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain`; 12 h, rolling
  every 1 h; no cookie cache, so revocation is immediate.
- Tenant context: only `identity.sessions.active_tenant_id`, written by switch-tenant / create-business after an active
  membership is verified, and re-checked against `tenancy.memberships` on every request. Missing → no tenant → 404.
- Permissions: policy rows per tenant, matrix cached in-process (LRU) and in Redis under `t:{tenant}:perm:v{n}`;
  `permissions_version` is bumped by a trigger on any grant change (a grant change outside the tenant context fails).
  Redis must be private and authenticated: whoever can write it can grant permissions.
- Rate limits (Redis fixed window, fail closed with 503 `RATE_LIMIT_UNAVAILABLE`): sign-in 10/min per IP and 5/min per
  email, sign-up 5/min per IP, other unsafe `/v1/auth/*` 10/min per session, create-business 5/min per user; at most 20
  owned tenants per user. Client IP = socket peer, or the Nth `X-Forwarded-For` entry from the right with
  `TRUST_PROXY_HOPS=N`; IPv6 bucketed by /64. Better Auth receives the same trusted IP.
- CSRF: cookie-bearing unsafe requests need an allowlisted `Origin` or `Sec-Fetch-Site: same-origin` (403
  `ORIGIN_REJECTED`); `*` is never a trusted origin and is rejected in production.
- Known gap: the per-email sign-in limit allows a cheap lockout of one account (P1-15).

### Implementation (P0-08b)

- Email verification: `requireEmailVerification`, no auto sign-in, and a uniform sign-up response (same body for a new
  and an existing email), so sign-up no longer reveals registered addresses. Links point at `CONSOLE_URL`.
- Second factor: emailed 6-digit OTP (Better Auth `twoFactor`), stored hashed, limited attempts per challenge; enabling
  is confirmed by an emailed code. The plugin's TOTP and backup-code routes are switched off (`disabledPaths`, 404):
  the emailed code is the only second factor.
- Passkeys (WebAuthn, `@better-auth/passkey`): RP ID `AUTH_RP_ID`, origins = the CORS allowlist. Registration needs a
  fresh session. A passkey is a full sign-in on its own, so user verification (PIN or biometrics) is required: an
  assertion without the UV flag is rejected (401 `USER_VERIFICATION_REQUIRED`) before the plugin verifies it.
- Invites: token = base64url(HMAC-SHA256(HMAC-SHA256(`INVITE_SECRET`, "wb:invite:v1"), `tenantId:inviteId`)), never
  stored, constant-time compared; 72 h expiry. Accept needs a signed-in, verified account whose email matches.
  Accepted and revoked are terminal (DB trigger); unknown, revoked, expired or wrong-email tokens all answer 404.
- Privilege ceiling: only owners create roles, edit role grants, change the owner role, or touch an owner member.
  A non-owner with `tenancy:manage` may assign (member update, invite) only roles they hold. All refusals are 404.
- Last owner: a demotion that would leave no active owner is 409; membership changes take a per-tenant advisory lock.
- Mail (`@wise-biz/mailer`): SMTP (local relay) or Resend. Production SMTP requires TLS (implicit on 465, STARTTLS
  otherwise). Bodies, subjects and addresses are never logged; Better Auth's logger is pinned to `warn` (its info lines
  contain emails). Invite mail is sent by the outbox consumer, so a mail outage never fails the request.

## Authorization

`@wise-biz/policy`: RBAC + ABAC.
- Role grants permissions (`sales:void`).
- Membership scope narrows to branches.
- Conditions: amount limits (`discount ≤ 10%`, `refund ≤ 5,000 LKR`), time windows, device class, shift open.
- Decision cached per (user, tenant, version) in Redis and shipped to devices as a signed snapshot for offline checks.
- Super-roles: `owner` (tenant), `platform_admin` (platform). Never grantable via UI: platform permissions.

### Granting `platform_admin`

The reserved role is a user-level fact in `tenancy.platform_admins`, not a tenant role (tenants cannot create or grant it: `tenancy.roles` refuses the name and the app roles have SELECT only). Ops grants or revokes it to an existing user with the migrator credentials:

```bash
DATABASE_MIGRATOR_URL=... node scripts/platform-admin.mts grant|revoke <userId> <operator> <reason>
```

Platform-mode database policies apply to the role `wb_platform` only, on its own API pool (ADR 0051).

The row keeps who, why and when (`granted_by`, `reason`, `revoked_at`, `revoked_by`). The API looks the user up on `/v1/platform/*`, where it adds the role for that request if the session has a passkey sign-in in the last 60 minutes (401 `PASSKEY_REQUIRED` otherwise, ADR 0055), and in the platform MCP sign-in below. Revoke takes effect on the next request.

A grant also deletes the user's passkeys and ends their sessions, because anything enrolled before it was not held to the admin rules. They then sign in and add a passkey with a permit (`deployment.md`, "Platform admin passkeys"). Granting again to a current admin leaves theirs alone.

Overrides: when an operator lacks permission (edit qty after add, price override, discount above limit, void, return without receipt, open drawer without sale), the UI asks for a supervisor PIN or step-up. The audit row records requester, approver, reason, before/after.

### Platform MCP sign-in (ADR 0055)

- Its own OAuth issuer at `/v1/platform-auth`, on only with `PLATFORM_MCP_URL`. One pre-registered public PKCE client; no dynamic registration; no sign-in routes.
- Platform admins only (anyone else gets 404), and only with a passkey sign-in in that session in the last 60 minutes (database clock). A password session is sent to the passkey page.
- A platform admin adds a passkey only with a passkey sign-in in that session in the last 60 minutes, or with a one-time 15 minute permit an operator creates on the server for that session (`deployment.md`). This holds with or without `PLATFORM_MCP_URL`. Creating and using a permit, and adding a passkey without one, are audited (ADR 0055).
- The store issuer at `/v1/auth` gives the platform client and resource nothing: its authorization routes answer 404, and neither exists in its view of the database.
- Every authorization shows the consent page; a consent on file or a client `prompt` never skips it.
- A password reset ends the user's sessions (and with them the passkey verifications) and disconnects platform clients, audited under the platform audit scope.
- The authorize request is rate limited per address; keys and discovery are not.
- Access tokens live 10 minutes and name no business. Refresh stops with the passkey age. The resource server checks issuer, audience, the grant (`createPlatformGrants`) and the role on every request.
- Network check (ADR 0053): before any of that, discovery included, the resource server verifies the `Cf-Access-Jwt-Assertion` header against the Access team's keys, issuer and application audience. Missing or invalid: 404. Keys unavailable: 503. Production does not start without it configured. Cloudflare Access requires a client certificate (mutual TLS); setup and revocation in `docs/runbooks/platform-mcp-access.md`.

## Devices

1. **Enroll:** app generates an Ed25519 keypair in secure storage (Android Keystore / iOS Secure Enclave-backed Keychain / Electron `safeStorage`; web: non-extractable WebCrypto key in IndexedDB, flagged low-trust).
2. App shows enrollment code/QR; owner approves in console, assigns branch and name. Optional: attestation (Play Integrity / App Attest) on P2.
3. Server stores public key, fingerprint, platform, app version, IP, first seen.
4. **Allow/deny lists:** status `pending | active | suspended | revoked | blacklisted`. Only `active` terminals can submit sales. Console and reports can be used from any authenticated device; transactions only from active terminals.
5. Heartbeat every 60 s online: battery, app version, unsynced count, last user, connection type, IP. Stored for 90 days; missed heartbeats alert.
6. Lost device: revoke → key rejected; on next contact device wipes local data.

### Implementation (P1-01a)

- **Enrollment inverts step 2:** the owner creates a one-time code in the console (branch + name, 15 min, 40 bits of Crockford base32, only its SHA-256 stored, never audited or idempotency-cached). The terminal redeems it with its public key, and the enroll request is signed by that key (proof of possession). Redeeming makes the device `active`: creating the code was the approval. So every row is tenant-scoped from the start and no unauthenticated "pending" table exists. Every refusal (unknown, expired, used, unsigned code) is the same 404; enroll is limited to 10/min per IP.
- **Lookup before tenant:** `withLookupTx` sets one transaction-local key (`app.device_id` or `app.enrollment_code`) and a SELECT-only policy exposes that single row while no tenant is active.
- **Signed requests:** kernel `deviceAuth` verifies every request that carries `signature` (RFC 9421 profile in `@wise-biz/http-signatures`: `@method`, `@path`, `@query`, `content-digest`, `x-wb-timestamp`, `x-wb-nonce`, `x-wb-device-id`; Ed25519; ±5 min). The nonce is claimed last (`SET dn:{device}:{nonce} NX EX 660`), fail closed. The device row is read on every signed request, so revocation applies to the next one. `requireDevice` returns 401 `DEVICE_REVOKED` (wipe) for revoked/blacklisted; `requireTerminal` also refuses `suspended`/`pending` with `DEVICE_INACTIVE`.
- Revoked and blacklisted are terminal states (409 on any change). Heartbeats are telemetry: not audited per beat.

### Operator PIN (P1-01b)

- An operator sets their own PIN (`PUT /v1/devices/pin`, 4–8 digits, no repeated or straight runs). Stored as: Argon2id **online** hash (m=19 MiB, t=2, p=1, `PIN_PEPPER` as the Argon2 secret, ~20 ms on the API); an HMAC-SHA256(pepper, tenant:pin) lookup that makes PINs unique per business; and an **offline verifier** (Argon2id m=8 MiB, t=1, no pepper, ≤ 150 ms on a low-end Android) for the signed policy snapshot.
- **Trade-off of the offline verifier:** the terminal has no pepper, so a stolen snapshot can be brute-forced (10^4–10^8 PINs at this cost: hours to days on a GPU). Mitigations: the snapshot is signed and expires, it is rotated on every PIN change, and a stolen terminal is revoked (its key stops working online at once).
- `POST /v1/devices/pin-login` needs an **active terminal** (signed) and an active membership. Wrong PINs are counted per operator; the counter and the audit row commit before the 401; the 5th failure locks the PIN until a supervisor (`devices:unlock`) unlocks it (audited). Unknown operators cost the same Argon2 time as a wrong PIN.
- A successful unlock opens a 12 h operator session bound to that terminal (`devices.operator_sessions`) and ends any previous one there; every request still carries the device signature.

## Request and transaction signing

- **Request signing** (devices): header `Signature-Input`/`Signature` per RFC 9421 over method, path, `content-digest`, `x-pos-timestamp`, `x-pos-nonce`. Server rejects skew > 5 min and replayed nonces (Redis SET with TTL).
- **Transaction signing:** every sale/return/void/shift close is hashed (canonical JSON, RFC 8785) and chained per terminal (`prev_hash`), then signed by the device key. Server verifies and stores both. A daily Merkle root per tenant is written to the WORM audit bucket → external tamper evidence.

## Audit

- `audit.audit_log(id, tenant_id, actor, action, entity, entity_id, before jsonb, after jsonb, reason, ip, device_id, request_id, prev_hash, hash, at)`, partitioned monthly, **append-only** (DB role has no UPDATE/DELETE).
- Written inside the same transaction as the change (Sahan rule).
- Hash chain per tenant, sealed asynchronously by the `audit-chainer` worker (chain order = `chain_seq`; ADR 0009); daily Merkle anchor per tenant; verification always checks against the anchor.
- Read in console with filters; export signed CSV.
- Every operation is logged: views of sensitive data (customer PII export, reports export) included.

## Platform-write snapshots and restore (ADR 0054)

- A restorable platform write commits its snapshot, audit row and outbox event in one transaction. The audit row carries the snapshot id and payload hash.
- Only `wb_platform` inserts and reads snapshots. No role updates one. `wb_worker` deletes them after 90 days.
- `POST /v1/platform/billing/restore` (platform admin, `Idempotency-Key`, reason; anyone else gets 404) is a new compensating write by the owning module. It never overwrites newer data: a changed row gives a conflict and nothing is written.
- Only kinds on the code allowlist restore. Audit rows, platform flags, platform admins and approvals never do.
- A restore that shortens a trial is destructive by effect. It runs with one admin until P2-11c (#63), which must put it behind the two-person rule.

## Platform write guard

- Every snapshotted platform command passes two checks in its own transaction: the write cap, then the `platform_writes` kill switch. A refusal writes nothing.
- Switch off: `409 CONFLICT`. It is read with no cache.
- Cap: 20 writes a minute per admin and 60 in total, checked and charged atomically in Redis; a bulk call costs one per row. Over it: `429 RATE_LIMITED` with `Retry-After`. Redis missing, slow or failing: `503 RATE_LIMIT_UNAVAILABLE`.
- A replay of a completed idempotent command returns the stored result without either check.
- `GET` and `POST /v1/platform/flags/platform-writes` read and flip the switch (platform admin, `Idempotency-Key`, `{ enabled, reason }`; anyone else gets 404). The flip is audited (platform audit scope `00000000-0000-7000-8000-000000000000`, so the chainer seals it), is exempt from the switch and the cap, and is not restorable.
- Dead-letter replay and discard requests check the switch too (`409 CONFLICT` while off; no write cap yet). Switching off cancels queued replays, switching back on clears any still queued, and the worker checks the switch before it sends one.

## Web security

| Control | Rule |
|---|---|
| CSP | Nonce-based strict CSP on console and storefront (auth-kit `security/csp`); `frame-ancestors 'none'` except payment iframes allowlisted |
| CSRF | Origin/`Sec-Fetch-Site` check on all unsafe methods (auth-kit `check-origin`); double-submit token for forms; machine paths (webhooks, device API) excluded but signature-verified |
| Cookies | `__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Strict` (console), short TTL + rolling |
| Headers | HSTS preload, `X-Content-Type-Options`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` minimal; COOP/COEP on POS web build |
| Rate limits | Edge (per IP), API (per user, per device, per tenant), auth endpoints fail-closed |
| Input | zod at every boundary; output encoding; rich text sanitized on write and read |
| SSRF | Allowlist for outbound integrations/webhooks; block private IP ranges |
| Secrets | Env + secret manager; parameters to pure functions; rotation without code change; constant-time compare |
| Admin hiding | Unauthorized admin/platform routes return 404 |

## Glass-break

Platform emergency access to a tenant (support incident, legal):
- Requires two platform admins (request + approve), reason, ticket ID, time box (default 60 min).
- Session watermarked, all actions audited with `glass_break=true`, tenant owner notified (unless legal hold).
- Tenant-side glass-break (owner locked out): recovery codes + platform-verified identity flow.
- Hidden unlock gate and IP allowlist for the platform console (auth-kit `login-unlock`, `security/allowlist`).

## Payments and PCI

- Card data never touches our code or devices: **semi-integrated** terminals (the terminal talks to the processor; we send amount, receive result + token) and hosted fields / redirect for online.
- Store only gateway tokens, last4, brand, auth code. Scope target: SAQ A (online) / P2PE-validated terminals in store.
- Webhooks from gateways: signature verified before parsing; idempotent by gateway event ID.

## Data protection

- Encryption at rest: Postgres (provider), object storage, device DB (SQLCipher or OS-level + key from keystore).
- PII minimization: customer phone/email hashed for lookup (`hmac(pepper, normalized)`), plaintext encrypted with tenant DEK (envelope encryption, KMS).
- Data export and delete per customer (GDPR-style; Sri Lanka PDPA 2022 compliant workflow).
- Backups encrypted; restore drills quarterly.

### Customer PII (P2-05a)

- **Key custody.** One master key, `CUSTOMER_KEK` (32 bytes, base64url, env only, rejected in production when it is the `.env.example` placeholder). It wraps random per-tenant keys stored in Postgres: `customers.tenant_keys` (one HMAC lookup key) and `customers.tenant_deks` (versioned AES-256-GCM data keys). Wrapping uses AES-256-GCM with AAD `customers/dek|<tenant>|<version>` / `customers/lookup|<tenant>`, so a wrapped key cannot be moved to another tenant or version. The `KeyWrapper` port (`kekId` stored per row) lets a KMS replace the env key later without a schema change. **Losing or changing `CUSTOMER_KEK` makes every encrypted customer field unreadable**; it is not rotatable yet (re-wrap job is a follow-up).
- **Fields.** Phone, email and notes are stored only as ciphertext (`0x01 | u32 dek version | iv12 | ct | tag16`, AAD `<tenant>|<record>|<field>`, so a ciphertext copied to another row, field or tenant fails to open). Phone (E.164 by tenant country) and email (trimmed, lower-cased) are also stored as `HMAC-SHA256(tenant lookup key, normalized)` for exact-match lookup and per-tenant uniqueness.
- **Rotation.** `rotate` adds DEK version max+1; new writes use it, old rows keep decrypting with their stored version.
- **Key cache.** Unwrapped keys live in a bounded in-process LRU (1000 entries). Key rows are created and read only in their own committed transaction, never inside a command transaction, so a rolled-back command cannot leave a cached key whose wrapped copy was never stored.
- **Trade-off: display name is plaintext.** `display_name` and a generated `name_key = lower(display_name)` stay plaintext so staff can prefix-search by name at the till. Name search is `name_key ^@ lower($q)` on a `COLLATE "C"` column: the planner derives leakproof `>=`/`<` bounds from `^@`, so the single btree `customers_name_idx (tenant_id, name_key, id)` serves prefix search and the keyset-ordered list under RLS with no Sort (`lower()`/`LIKE` are not leakproof and cannot be index conditions).
- **Input.** Every text field rejects NUL with 422 (Postgres text cannot hold it). Phones normalize to E.164 by tenant country: `(0)` trunk marker and punctuation stripped, `00` read as `+`, a number already carrying the tenant code is detected by national-number length; no tenant country means only `+`/`00` numbers are accepted.
- **Encrypted fields also include** the address `label`, sealed inside the address `data_enc`. Keys are warmed in their own transaction before the command transaction opens, so a command holds one pool connection. Consent `recorded_at` uses `clock_timestamp()` so several changes in one transaction keep their order.
- **No plaintext outside the row.** Create and patch return a PII-free summary, so the idempotency store never holds plaintext; export runs with idempotency off. Events and audit rows carry ids only. The API logger redacts `phone` and `email` keys.
- **Erase.** Deletes addresses and nulls name, hashes, ciphertexts and notes in one transaction (`erased_at` set, event `customers.customer.erased`). Consent history stays as the legal record of what was agreed, keyed by customer id only.

## Monitoring

- Security events to `audit` topic → SIEM (P2): failed PINs, device revocations, permission changes, glass-break, MCP destructive calls, anomalous refunds/voids per operator.
- Fraud signals for DSS: refunds without receipt, voids after payment, drawer opens without sale, discount abuse, sales at odd hours.
