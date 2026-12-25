# 0050: The API lists and revokes MCP grants through SECURITY DEFINER functions

Status: accepted (2026-12-24). Extends 0010 and 0049.

## Context

The console lists and revokes connected MCP clients. A revoke must commit together with its audit row and outbox event.
The OAuth tables are readable by `wb_identity` (and, for the grant columns, `wb_mcp`) only, and audit, outbox and idempotency rows are written by `wb_app`
only, so neither role can do the whole transaction on its own tables.

## Decision

`identity/0004_mcp_grants.sql` adds `identity_api.list_mcp_grants` and `identity_api.revoke_mcp_grant`, both `SECURITY DEFINER`
with a pinned `search_path`. `0006_mcp_last_use.sql` adds `last_used_at` to the list. `wb_app` gets `USAGE` on `identity_api` and `EXECUTE` on these two functions. It still
holds nothing on the `identity` schema, which `findGlobalSchemaLeaks` enforces. Both take the business from `app.tenant_id`, never from an argument.

Any member sees and revokes their own clients; `tenancy:manage` covers the whole business.

## Consequences

- The delete, audit row, outbox event and idempotency key are one transaction.
- `identity_api` is the identity module's surface for `wb_app`: any future function there must take the tenant from
  `app.tenant_id` and revoke `EXECUTE` from `PUBLIC`.
- Revoke goes through `runCommand` without a permission (there is none every member holds), so the owner filter passed
  to the function is the authorization.
- A suspended business cannot revoke: the API refuses every write (402).
