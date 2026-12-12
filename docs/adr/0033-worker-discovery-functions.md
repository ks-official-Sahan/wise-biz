# ADR 0033: Worker jobs find work through ids-only discovery functions, not row policies

Status: accepted · 2026-12-12 · narrows ADR 0013 for tables that hold PII

## Context

ADR 0013 lets a module give `wb_worker` a `FOR SELECT TO wb_worker USING (true)` policy so a scheduled job can find
which tenants have work. It also says a SECURITY DEFINER function cannot help, because the table owner is subject to
FORCE RLS. That holds only while the owner has no policy of its own. Payments (ADR 0032, migration 0002) showed the way
around it: a policy `TO wb_migrator` that opens only while a transaction-local flag is set, and a SECURITY DEFINER
function, owned by `wb_migrator`, that sets the flag, returns ids, and clears it.

In orders, ADR 0013's policies exposed every column of every tenant's orders, quotes and customer messages to a bare
`wb_worker` query: order notes, customer ids, and message subjects and bodies (customer PII).

## Decision

- A worker job that must find work across tenants calls a SECURITY DEFINER function. The function:
  - returns only ids (tenant id, row id);
  - validates and caps its inputs (batch at most 1000, skip lists at most 10,000);
  - sets a module flag with `set_config(<flag>, 'on', true)`, runs one query on a partial index, then clears the flag;
  - pins `search_path = pg_catalog, <schema>, pg_temp`;
  - has `EXECUTE` revoked from PUBLIC and granted to `wb_worker` only.
- The matching policy is `FOR SELECT TO wb_migrator USING (current_setting(<flag>, true) = 'on' AND <the job's filter>)`.
  `wb_worker` gets no cross-tenant row policy.
- Everything the job reads and writes after discovery runs in a per-tenant `withTenantTx`, as before (ADR 0012).
- Orders adopts this now (migration 0005: `orders.due_holds`, `orders.expired_quote_tenants`,
  `orders.tenants_with_open_messages`). The other ADR 0013 policies (inventory, reporting, devices, customers
  campaigns) are reviewed table by table; a table that holds PII or free text moves to this pattern when next touched.

## Consequences

- A compromised `wb_worker` learns which tenants have due work and the ids, not the content.
- Each new scan needs a function and a migration rather than a query in TypeScript. The function body is the scan.
- `wb_migrator` gains read policies gated by a flag only its own functions set; a migration session could set the
  flag by hand, but it already owns the tables.
