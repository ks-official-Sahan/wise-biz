# 0049. Store MCP authorization

Status: Accepted
Date: 2026-12-24

## Context
The Store MCP server (`apps/mcp-store`, `docs/architecture/mcp.md`) lets an owner connect an AI client with their normal account. MCP clients need OAuth 2.1 with PKCE, discovery and dynamic client registration. An account can belong to several businesses, and access must stop as soon as it is revoked.

## Decision
- **Authorization server:** Better Auth's `mcp()` and `jwt()` plugins inside `modules/identity`, on only when `createIdentity` gets `mcp` options. The audience of every access token is the Store MCP URL. Tokens are EdDSA JWTs that live 10 minutes. The `jwt()` session-token route (`/token`) is off.
- **Resource server:** `apps/mcp-store` is stateless. It verifies each token against the JWKS and holds no auth secret. It serves Streamable HTTP through `createMcpHandler`.
- **Tenant binding:** one grant is for one business. `postLogin.consentReferenceId` returns the session's active tenant, so consent and refresh tokens are keyed to it. A session with no active tenant is sent to the picker page first. A user who already has an active business never sees the picker, so the consent page must name the business. `customAccessTokenClaims` copies the reference into `tenant_id`. A token without a UUIDv7 `tenant_id` is refused.
- **Revocation:** a valid signature is not enough. Every request reads the consent (and that the client is not disabled) and the membership, in parallel, one query each. Deleting the consent, disabling the client, or suspending the membership or tenant fails the next call with 401. A failed read answers 503, never a pass. The consent read uses `oauth_consents_grant_idx (user_id, client_id, reference_id)`.
- **Open dynamic client registration** (owner decision 2026-12-24). Any client may register without a session. It gains nothing until a signed-in user consents. A registration that omits `application_type` and uses a loopback redirect counts as native.
- **Storage:** the plugin tables are in the global `identity` schema (`0003_oauth_provider.sql`), readable by `wb_identity` only. Like the other identity tables they carry no `tenant_id` column and no RLS: the adapter cannot set the tenant GUC. A grant's tenant is `reference_id`.
- **Console list and revoke:** `0004_mcp_grants.sql` adds two `SECURITY DEFINER` functions that `wb_app` may execute (it gains schema usage, no table privilege), so the delete commits with its audit row and outbox event. Both read the business from `app.tenant_id`. Any member sees and revokes their own clients; `tenancy:manage` covers the whole business.

## Packages
| Package | Version | Licence | Unpacked size |
|---|---|---|---|
| `@better-auth/mcp` | 1.7.12 | MIT | 24 kB |
| `@better-auth/oauth-provider` | 1.7.12 (override) | MIT | 634 kB |
| `@modelcontextprotocol/server` | 2.6.0 | Apache-2.0 | 8.6 MB |
| `@modelcontextprotocol/client` (tests only) | 2.6.0 | Apache-2.0 | 8.2 MB |

All are server side; none reaches the POS bundle. `oauth-provider` is pinned in `pnpm-workspace.yaml` because later patches peer a newer `better-auth`; bump the three together.

## Consequences
- Each MCP request costs two indexed reads.
- `apps/mcp-store` connects as `wb_identity` for the consent read, so it can read the other identity tables too. A narrower role with `SELECT` on `oauth_consents` and `oauth_clients` would close this.
- A client whose grant is deleted may keep a refresh token that can still mint access tokens. The resource server refuses them. The revoke action must delete refresh tokens with the consent.
- Before this is exposed: mount the OAuth routes in `apps/api` (including `/.well-known/oauth-authorization-server/v1/auth`), build the login, business picker and consent pages, and rate-limit `/v1/auth/oauth2/register`.
