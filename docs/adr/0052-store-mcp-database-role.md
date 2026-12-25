# 0052. Store MCP uses its own database role

Status: Accepted
Date: 2026-12-25

## Context
`apps/mcp-store` connected as `wb_app`, which holds DML on almost every table. Its 19 tools need a small part of that.

## Decision
- The tool reads and writes connect as `wb_store_mcp` (`DATABASE_STORE_MCP_URL`; login, `NOBYPASSRLS`, limit 50, no default privileges). The process no longer takes `DATABASE_URL`. The OAuth grant is still read as `wb_mcp` (ADR 0049).
- Each module grants its own tables in its own migration, with column grants where a whole table is not needed.
- `apps/mcp-store/test/db-role.test.ts` lists every effective privilege of the role, so a new grant is a visible diff.
- On `infra.idempotency_keys` a restrictive policy limits the role to keys shaped like its own writes (`%:mcp-%`). API clients choose their key suffix, so a client key containing that pattern is visible too.

## Limit
The role still sets `app.tenant_id` itself. It narrows **which tables** a compromised Store MCP host reaches, not **which tenant**. Within those tables it can still do what the tools do, without the application's checks: for example replace a member's role rows, set prices or adjust stock.

## Consequences
- One more secret.
- A new Store tool, or a new statement in a module command it calls, needs a grant in the owning module's migration and a line in the privilege test.
