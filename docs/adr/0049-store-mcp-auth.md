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
- **Database role of the resource server** (2026-12-25). `apps/mcp-store` reads the grant as `wb_mcp` (`DATABASE_MCP_IDENTITY_URL`; its other queries: ADR 0052). `wb_mcp` holds `SELECT` on `oauth_consents (user_id, client_id, reference_id)` and `oauth_clients (client_id, name, disabled)` and nothing else in `identity` (`0005_mcp_role.sql`). Provisioning creates the role; on an existing database it must exist before that migration runs.
- **Revoking is audited** (2026-12-25). `/oauth2/delete-consent` is disabled; `/v1/mcp-grants/revoke` is the way. A password reset revokes every grant of the user in every business, each with its audit row and outbox event. No password-reset mail is configured yet, so this takes effect when the reset flow is turned on. `/change-password` does not revoke.
- **Last use** (2026-12-25): the console shows the newest refresh token of a grant. Access tokens are JWTs and are not stored, so it is accurate to 10 minutes, and unknown for a client that never asked for `offline_access`.
- **Confirm tokens rely on the client** (2026-12-25). The preview returns the token to the model, so the server cannot tell whether a person approved. Human approval is the MCP client's per-call prompt; the preview tells the client to show the diff first.
- **Suspended tenant** (owner decision 2026-12-25). Read tools keep working; confirm-mode writes are refused with a billing notice. So `resolveEntitlements` keeps `mcp.store` for status `suspended` (not `canceled`), matching the console being read-only.
- **No console approval for high-risk writes** (owner decision 2026-12-25). Approving a write in the console, outside the MCP client, is a deliberate follow-up: build it only if pilots ask.
- **Open dynamic client registration** (owner decision 2026-12-24). Any client may register without a session. It gains nothing until a signed-in user consents. A registration that omits `application_type` and uses a loopback redirect counts as native.
- **Storage:** the plugin tables are in the global `identity` schema (`0003_oauth_provider.sql`), readable by `wb_identity`, apart from the columns `wb_mcp` reads (below). Like the other identity tables they carry no `tenant_id` column and no RLS: the adapter cannot set the tenant GUC. A grant's tenant is `reference_id`.
- **Customer contact lookup goes through the API** (owner decision 2026-12-25). `apps/mcp-store` never holds `CUSTOMER_KEK`. Finding a customer by phone or email and masking the result both need that key, so every `customer_lookup`, masked or not, is sent to `POST /internal/mcp/customer-lookup` in `apps/api` with the caller's own access token. The API verifies the token as the MCP server does (JWKS, issuer, audience `STORE_MCP_URL`, `tenant_id`), reads consent, membership, the `mcp.store` entitlement and `customers:read` again, and masks unless the caller holds `customers:view_pii`. Every refusal is 404. The path is outside `/v1`, and both nginx configurations deny `/internal/`.
- **Audit arguments are keyed** (owner decision 2026-12-25). The audit row stores HMAC-SHA256 of the canonical tool arguments under `MCP_AUDIT_HASH_KEY`, for all tools. A plain hash of a phone number or email can be recovered by guessing.

- **OAuth scopes are not enforced** (P2-10 hardening, 2026-12-25). No permission scopes are defined and the MCP server does not read the `scope` claim. What a client may do is the member's role permissions, read on every call, so a role change applies at once. Per-client scopes would need a consent screen that lists them and an owner decision.
- **Audit client name** (2026-12-25): the name registered at the authorization server, not the one the client declares on a call. Still untrusted text. Refused and failed calls are audited without arguments.

## Packages
| Package | Version | Licence | Unpacked size |
|---|---|---|---|
| `@better-auth/mcp` | 1.7.32 | MIT | 36 kB |
| `@better-auth/oauth-provider` | 1.7.32 (override) | MIT | 700 kB |
| `@modelcontextprotocol/server` | 2.6.0 | Apache-2.0 | 8.7 MB |
| `@modelcontextprotocol/client` (tests only) | 2.6.0 | Apache-2.0 | 8.2 MB |
| `@sahan-sac/ai-core` | 0.7.0 | Apache-2.0 | 376 kB |
| `@hono/node-server` | 2.1.5 | MIT | 228 kB |

2026-12-25: the Better Auth family moved from 1.7.12 to 1.7.32 for security advisory GHSA-q747-mqgr-4gh7.

All are server side; none reaches the POS bundle. `oauth-provider` is pinned in `pnpm-workspace.yaml` on the same patch as `better-auth`; bump the family together. Licences are on the allowlist (`pnpm licenses:check`, run in `security.yml`).

## Consequences
- Each MCP request costs two indexed reads.
- A client whose grant is deleted may keep a refresh token that can still mint access tokens. The resource server refuses them. The revoke action must delete refresh tokens with the consent.
- `customer_lookup` depends on the API being up; a failed or refused call is a tool error, never an empty or partial answer. `apps/mcp-store` reaches it at `AUTH_INTERNAL_URL`.
- The internal route forwards the MCP access token, so it accepts a token made for the MCP server. A holder of that token who can reach the API inside the network can call the route directly, which skips the MCP rate limit and audit row.
- Changing `MCP_AUDIT_HASH_KEY` means older rows can no longer be matched to arguments.
- Before this is exposed: mount the OAuth routes in `apps/api` (including `/.well-known/oauth-authorization-server/v1/auth`), build the login, business picker and consent pages, and rate-limit `/v1/auth/oauth2/register`.
