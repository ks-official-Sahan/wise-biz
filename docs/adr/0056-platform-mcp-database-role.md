# 0056. Platform MCP uses its own database role

Status: Accepted
Date: 2026-12-26
Extends 0051 and 0055.

## Context
`apps/mcp-platform` serves platform staff, whose calls name no business of their own. `wb_platform` (ADR 0051) is the role the platform-mode RLS policies apply to, so a server using it could reach the kill switch, approvals and platform writes. A lookup needs none of that.

## Decision
- The server connects as `wb_platform_mcp` (`DATABASE_PLATFORM_MCP_URL`; login, `NOBYPASSRLS`, limit 10, no default privileges). No `app.platform` policy applies to it, and it takes no `DATABASE_URL`.
- It reads one business at a time: the tool's transaction sets `app.tenant_id` to the business asked for, and the existing `tenant_isolation` policies do the rest. Column grants cover only what the tool returns.
- The platform-admin check uses the existing `select_self` policy: the live row of `app.user_id`.
- The role holds nothing on the `identity` schema. The sign-in check is `identity_api.find_platform_grant(user, client, sid)`, a `SECURITY DEFINER` function (ADR 0050) whose body is `PLATFORM_GRANT_SQL`; a test keeps the two equal. This replaces the sentence in ADR 0055 that the server "gets read access to the new table".
- A restrictive policy lets it insert audit rows only with `actor_type = 'mcp'` under the platform audit scope. The read and the audit row commit in one transaction, so no data is returned without its row.
- `apps/mcp-platform/test/db-role.test.ts` lists every effective privilege.

## Limit
As in ADR 0052, the role sets `app.tenant_id` and `app.user_id` itself. A compromised host can read the listed columns of any business one at a time and learn whether a user id is a platform admin. It can also write audit rows under the platform scope in another actor's name. It cannot change tenant data.

## Consequences
- One more secret.
- A new platform tool needs a grant in the owning module's migration and a line in the privilege test.
- A change to the grant conditions needs a new identity migration that replaces the function.
