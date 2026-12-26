# 0055. Platform MCP authorization

Status: Accepted
Date: 2026-12-26
Extends 0049.

## Context
Platform staff connect an AI client to the platform MCP server. Its tokens act across businesses, so they need their own issuer and audience, a recent passkey sign-in, and no self-registration. The OAuth provider's post-login callbacks receive the user, session and scopes, not the requested resource, so one instance cannot apply different rules to the two servers.

## Decision
- **Second authorization server.** `createIdentity({ platform })` builds a second Better Auth instance at `/v1/platform-auth` on the same identity tables, secret, keys and session cookie. It is on only when `PLATFORM_MCP_URL` is set. The Store MCP instance is unchanged.
- **Routes.** An exact list: authorize (GET), consent, continue, token, jwks and the RFC 8414 discovery document. Every other path, including all sign-in routes, is 404.
- **Store issuer.** When the platform server is on, the Store MCP instance cannot read the platform client or resource rows, so no code or refresh token of that client yields a token there, however the request names it. Its authorize, consent and continue routes answer 404 to either name.
- **Consent every time.** The client's authorize request is always treated as `prompt=consent`, whatever it sent.
- **One client.** A public PKCE client `wise-biz-platform-mcp` with loopback redirect addresses, written from configuration and linked to the platform resource. No dynamic registration. Authorize, consent, continue and token accept this client id and this resource only. Disabling the client row stops it.
- **Platform admins only.** Authorize, consent and continue answer 404 to a signed-in user without the role. The check is the kernel's platform-admin lookup, injected as a port.
- **Passkey freshness.** A successful passkey sign-in with user verification writes `identity.passkey_verifications` for the session it creates, stamped by the database clock. No other sign-in writes it. Without a row younger than 60 minutes, authorize redirects to the console passkey page.
- **Enrolment for platform admins.** Adding a passkey needs a passkey verification in the current session within 60 minutes, or a one-time permit (identity 0008): for one session, 15 minutes by the database clock, created only by `scripts/passkey-permit.mts` as the migrator role. The permit is deleted in the transaction that inserts the passkey, so it works once and a failed registration keeps it. The options and verify routes refuse early with 403 `PASSKEY_PERMIT_REQUIRED` and the session id, which the admin reads to the operator. Bound to the user alone, a permit could be used first by anyone who knew the password. The role is looked up at request time and an error refuses. It applies with or without `PLATFORM_MCP_URL`. Everyone else enrols as before.
- **Platform console API.** `/v1/platform/*` uses the same rule: the kernel's session resolver grants `platform_admin` only when this session has a passkey sign-in under 60 minutes old, so every route behind it is covered. An admin without one gets 401 `PASSKEY_REQUIRED` and the console sends them to the passkey page. Anyone else still gets 404, so the answer tells only an admin that the area exists. A lookup error refuses. It applies with or without `PLATFORM_MCP_URL`.
- **Tokens.** Access tokens live 10 minutes, carry `sid` and no `tenant_id`. The only scope is `offline_access`. Every issue, at code exchange and at refresh, checks the passkey age, the role, the client, the resource and the platform consent reference. There is no renewal past 60 minutes.
- **Consent reference.** The fixed value `platform`, which is not a UUID. Business lists and revocation never match it. A password reset ends the sessions and deletes these consents and tokens. Each consent gets an audit row under the platform audit scope, in the deleting transaction; they belong to no business, so there is no outbox event. That transaction runs as `wb_app`: it sets `app.tenant_id` to `platform` to call `identity_api.revoke_mcp_grant`, then to the audit scope for the insert, so no role gains a privilege.
- **Resource server contract.** For every request it must verify the signature, issuer (`{AUTH_URL}/v1/platform-auth`) and audience, call `createPlatformGrants(pool).find(sub, azp, sid)`, and check the platform-admin role. It gets read access to the new table with its own role.

## Consequences
- An admin who loses their only passkey needs someone with server access (`deployment.md`, "Platform admin passkeys").
- Granting the role (`scripts/platform-admin.mts`) deletes the user's passkeys and sessions in the same transaction, so a passkey enrolled earlier is never trusted as an admin's. Someone who already was an admin keeps theirs: review those once. A registration or sign-in already in flight during the grant can still finish just after it.
- The rule covers adding passkeys only. Any session of the user can still rename or delete them; a deletion can only force the permit path.
- Creating and using a permit, and an admin adding a passkey without one, are audited under the platform audit scope with the session id. The passkey is stored as `wb_identity`, which cannot write the audit log, so a `SECURITY DEFINER` trigger on the permit's deletion writes the row in that transaction; without a permit, `identity.record_admin_passkey` does. `wb_identity` gains only the right to call that function, which records a passkey that exists, for a session in which its owner signed in with a passkey. Without the audit tables, using a permit fails.
- A platform operator signs in with a passkey at least every 60 minutes of tool or platform console use. A form open when the hour ends is not submitted: the admin signs in and enters it again. The operator also approves the consent page each time a client authorizes.
- The console passkey and consent pages must not send `oauth_query` to `/v1/auth`; the store issuer answers 404 to a platform request.
- The console has two pages, `/connect/platform/passkey` and `/connect/platform/consent`. After the passkey sign-in the first calls `/v1/platform-auth/oauth2/continue` with `{ postLogin: true, oauth_query }`. It is also where a platform admin adds a passkey, and it shows the session id when a permit is needed.
- The redirect addresses are fixed in `apps/api`; changing them is a code change.
- The session is the normal console session, so signing out ends platform access.
