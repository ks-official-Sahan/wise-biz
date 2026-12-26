# 0055. Platform MCP authorization

Status: Accepted
Date: 2026-12-26
Extends 0049.

## Context
Platform staff connect an AI client to the platform MCP server. Its tokens act across businesses, so they need their own issuer and audience, a recent passkey sign-in, and no self-registration. The OAuth provider's post-login callbacks receive the user, session and scopes, not the requested resource, so one instance cannot apply different rules to the two servers.

## Decision
- **Second authorization server.** `createIdentity({ platform })` builds a second Better Auth instance at `/v1/platform-auth` on the same identity tables, secret, keys and session cookie. It is on only when `PLATFORM_MCP_URL` is set. The Store MCP instance is unchanged.
- **Routes.** An exact list: authorize (GET), consent, continue, token, jwks and the RFC 8414 discovery document. Every other path, including all sign-in routes, is 404.
- **One client.** A public PKCE client `wise-biz-platform-mcp` with loopback redirect addresses, written from configuration and linked to the platform resource. No dynamic registration. Authorize, consent, continue and token accept this client id and this resource only. Disabling the client row stops it.
- **Platform admins only.** Authorize, consent and continue answer 404 to a signed-in user without the role. The check is the kernel's platform-admin lookup, injected as a port.
- **Passkey freshness.** A successful passkey sign-in with user verification writes `identity.passkey_verifications` for the session it creates, stamped by the database clock. No other sign-in writes it. Without a row younger than 60 minutes, authorize redirects to the console passkey page.
- **Tokens.** Access tokens live 10 minutes, carry `sid` and no `tenant_id`. The only scope is `offline_access`. Every issue, at code exchange and at refresh, checks the passkey age, the role, the client, the resource and the platform consent reference. There is no renewal past 60 minutes.
- **Consent reference.** The fixed value `platform`, which is not a UUID. Business lists and revocation never match it. A password reset deletes these consents and tokens. They belong to no business, so there is no tenant audit row or outbox event.
- **Resource server contract.** For every request it must verify the signature, issuer (`{AUTH_URL}/v1/platform-auth`) and audience, call `createPlatformGrants(pool).find(sub, azp, sid)`, and check the platform-admin role. The audience alone is not enough. It gets read access to the new table with its own role.

## Consequences
- A platform operator signs in with a passkey at least every 60 minutes of tool use.
- The console needs two pages, `/connect/platform/passkey` and `/connect/platform/consent`. After the passkey sign-in the page calls `/v1/platform-auth/oauth2/continue` with `{ postLogin: true, oauth_query }`. Until the pages exist the flow cannot be completed in a browser.
- The redirect addresses are fixed in `apps/api`; changing them is a code change.
- The session is the normal console session, so signing out ends platform access.
