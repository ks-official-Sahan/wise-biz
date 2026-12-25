# 0052. Store MCP uses its own database role

Status: Accepted
Date: 2026-12-25

## Context
`apps/mcp-store` connected as `wb_app`, which holds DML on almost every table. Its 19 tools need a small part of that.

## Decision
- The tool reads and writes connect as `wb_store_mcp` (`DATABASE_STORE_MCP_URL`; login, `NOBYPASSRLS`, limit 50, no default privileges). The process no longer takes `DATABASE_URL`. The OAuth grant is still read as `wb_mcp` (ADR 0049).
- Each module grants its own tables in its own migration, with column grants where a whole table is not needed.
- `apps/mcp-store/test/db-role.test.ts` lists every effective privilege of the role, so a new grant is a visible diff.

Restrictive policies `TO wb_store_mcp` narrow the writes (other roles are unaffected):

| Table | The role may only |
|---|---|
| `infra.outbox` | insert the events its tools emit, with an envelope that matches the row's type and tenant |
| `infra.idempotency_keys` | see and write keys that start `<uuid>:mcp-`. API clients choose their key suffix, so an API key that starts `mcp-` is visible too |
| `tenancy.membership_roles` | add or remove non-owner roles. `change_staff_role` refuses an owner grant or removal; that is console-only |
| `devices.devices` | suspend an active or suspended device |
| `procurement.purchase_orders`, `po_lines` | insert draft orders; insert and delete lines of draft orders |
| `pricing.promotions` | insert drafts; update to `archived` |
| `audit.audit_log` | insert rows with `actor_type = 'mcp'` |

- A blocked `DELETE` or `UPDATE` (the `USING` side) changes no rows and raises no error. So `suspend_device` answers "Not found", not "Conflict", for a pending, revoked or blacklisted device.
- At startup, and on every new connection, `apps/mcp-store` requires `current_user = wb_store_mcp` on the tool pool, and `apps/api` requires `wb_platform` on the platform pool (`requireRole`, `packages/db`). A wrong role stops the service at startup. If the database cannot be reached then, the service starts and refuses any connection with the wrong role later.

## Limit
The role still sets `app.tenant_id` itself. It narrows **which tables and which changes** a compromised Store MCP host reaches, not **which tenant**. Within them it can still act without the application's checks: for example give a member any non-owner role, set prices, rename a device or adjust stock.

## Consequences
- One more secret.
- A new Store tool, or a new statement in a module command it calls, needs a grant in the owning module's migration and a line in the privilege test.
