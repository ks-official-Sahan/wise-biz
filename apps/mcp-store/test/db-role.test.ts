import { join } from "node:path";

import { createPool, loadRegistry, migrate, withTenantTx } from "@wise-biz/db";
import { withPlatformTx } from "@wise-biz/db/platform";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** Every privilege of wb_store_mcp. A new grant must show up as a change to this list (ADR 0052). */
const EXPECTED = [
  "audit.audit_log INSERT (action, actor_id, actor_type, after, before, device_id, entity, entity_id, ip, reason, request_id, tenant_id)",
  "billing.entitlement_grants SELECT (enabled, ends_at, key, limit_value, starts_at, tenant_id, unlimited)",
  "billing.plan_features SELECT",
  "billing.plans SELECT (code, id, name, tenant_id)",
  "billing.subscriptions SELECT (current_period_end, entitlements_version, plan_id, status, tenant_id, trial_ends_at)",
  "catalog.variants SELECT (id, name, tenant_id)",
  "devices.devices SELECT (app_version, branch_id, enrolled_at, id, last_seen_at, name, platform, status, status_changed_at, tenant_id)",
  "devices.devices UPDATE (branch_id, name, status, status_changed_at)",
  "infra.idempotency_keys INSERT",
  "infra.idempotency_keys SELECT",
  "infra.idempotency_keys UPDATE (created_at, expires_at, request_hash, response_body, response_headers, response_status, status)",
  "infra.outbox INSERT (headers, id, key, payload, tenant_id, topic, type, version)",
  "inventory.adjustment_lines INSERT",
  "inventory.adjustments INSERT",
  "inventory.batches SELECT",
  "inventory.gap_cases SELECT",
  "inventory.gap_tasks SELECT",
  "inventory.stock_balances INSERT",
  "inventory.stock_balances SELECT",
  "inventory.stock_balances UPDATE (qty, updated_at, version)",
  "inventory.stock_movements INSERT",
  "inventory.stock_movements SELECT",
  "inventory.stock_thresholds SELECT (location_id, low_since, tenant_id)",
  "inventory.variant_facts SELECT (archived, tenant_id, tracks_batches, variant_id)",
  "pricing.price_lists SELECT",
  "pricing.price_lists UPDATE (updated_at, version)",
  "pricing.prices DELETE",
  "pricing.prices INSERT",
  "pricing.prices SELECT",
  "pricing.prices UPDATE (price_minor, updated_at)",
  "pricing.promotions INSERT",
  "pricing.promotions SELECT",
  "pricing.promotions UPDATE (published_at, status, updated_at, version)",
  "procurement.po_lines DELETE",
  "procurement.po_lines INSERT",
  "procurement.po_lines SELECT",
  "procurement.po_sequences INSERT",
  "procurement.po_sequences SELECT",
  "procurement.po_sequences UPDATE (last_no)",
  "procurement.purchase_orders INSERT",
  "procurement.purchase_orders SELECT",
  "procurement.suppliers SELECT",
  "reporting.rollup_day SELECT",
  "reporting.rollup_operator_day SELECT",
  "reporting.rollup_sku_day SELECT",
  "sales.return_lines SELECT",
  "sales.returns SELECT",
  "sales.sale_lines SELECT",
  "sales.sale_tenders SELECT",
  "sales.sales SELECT",
  "sales.voids SELECT",
  "schema audit USAGE",
  "schema billing USAGE",
  "schema catalog USAGE",
  "schema devices USAGE",
  "schema infra USAGE",
  "schema inventory USAGE",
  "schema pricing USAGE",
  "schema procurement USAGE",
  "schema reporting USAGE",
  "schema sales USAGE",
  "schema tenancy USAGE",
  "schema theming USAGE",
  "tenancy.branches SELECT (archived_at, id, tenant_id)",
  "tenancy.locations SELECT (archived_at, id, tenant_id)",
  "tenancy.membership_roles DELETE",
  "tenancy.membership_roles INSERT",
  "tenancy.membership_roles SELECT",
  "tenancy.memberships SELECT (branch_ids, created_at, id, status, tenant_id, user_id)",
  "tenancy.role_permissions SELECT",
  "tenancy.roles SELECT",
  "tenancy.settings SELECT",
  "tenancy.tenants SELECT (permissions_version, status, tenant_id)",
  "theming.themes SELECT",
  "theming.themes UPDATE (published_at, status, version)",
];

const ROOT = join(import.meta.dirname, "..", "..", "..");

/** Effective privileges, PUBLIC and inheritance included; column grants are listed with their columns. */
const PRIVILEGES_SQL = `
with rel as (
  select c.oid, c.relkind, n.nspname || '.' || c.relname as name
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname !~ '^pg_' and n.nspname not in ('information_schema', 'public')
    and c.relkind in ('r', 'p', 'v', 'm', 'f') and not c.relispartition
), tab as (
  select r.name, p.priv, has_table_privilege('wb_store_mcp', r.oid, p.priv) as whole, r.oid
  from rel r cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as p(priv)
)
select name || ' ' || priv as line from tab where whole
union all
select t.name || ' ' || t.priv || ' (' || string_agg(a.attname, ', ' order by a.attname) || ')'
from tab t join pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
where not t.whole and t.priv in ('SELECT','INSERT','UPDATE','REFERENCES')
  and has_column_privilege('wb_store_mcp', t.oid, a.attnum, t.priv)
group by t.name, t.priv
union all
select 'schema ' || n.nspname || ' ' || p.priv
from pg_namespace n cross join unnest(array['USAGE','CREATE']) as p(priv)
where n.nspname !~ '^pg_' and n.nspname not in ('information_schema', 'public')
  and has_schema_privilege('wb_store_mcp', n.oid, p.priv)
union all
select 'sequence ' || n.nspname || '.' || c.relname
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where case when c.relkind = 'S' then has_sequence_privilege('wb_store_mcp', c.oid, 'USAGE,SELECT,UPDATE') end
union all
select 'definer ' || n.nspname || '.' || p.proname
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.prosecdef and p.prorettype <> 'trigger'::regtype and n.nspname !~ '^pg_'
  and has_schema_privilege('wb_store_mcp', n.oid, 'USAGE') and has_function_privilege('wb_store_mcp', p.oid, 'EXECUTE')`;

let db: TestDatabase;
let store: pg.Pool;
let admin: pg.Pool;
const tenantId = uuidv7();

const inTenant = (sql: string, params: unknown[] = []) =>
  withTenantTx(store, { tenantId, requestId: "role-test" }, (tx) => tx.query(sql, params));

beforeAll(async () => {
  db = await testDatabase();
  // Every module, so a grant anywhere shows up in the list.
  await migrate(
    db.url("migrator"),
    (await loadRegistry(ROOT)).map((e) => ({
      module: e.module,
      dir: join(ROOT, "modules", e.module, "migrations"),
    })),
  );
  store = createPool(db.url("store_mcp"), { max: 2 });
  admin = createPool(db.url("admin"), { max: 1 });
  await admin.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'Role Shop')", [
    tenantId,
  ]);
}, 180_000);

afterAll(async () => {
  await Promise.all([store.end(), admin.end()]);
  await db.drop();
});

describe("wb_store_mcp", () => {
  it("is a plain login role with limits", async () => {
    const r = await admin.query(
      `select rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolconnlimit, rolconfig,
              (select count(*)::int from pg_auth_members m where m.member = r.oid) as memberships,
              (select count(*)::int from pg_default_acl d, aclexplode(d.defaclacl) a where a.grantee = r.oid) as defaults
         from pg_roles r where rolname = 'wb_store_mcp'`,
    );
    expect(r.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolconnlimit: 50,
      rolconfig: ["statement_timeout=15s", "idle_in_transaction_session_timeout=30s"],
      memberships: 0,
      defaults: 0,
    });
  });

  it("holds exactly the listed privileges", async () => {
    const r = await admin.query<{ line: string }>(PRIVILEGES_SQL);
    expect(r.rows.map((x) => x.line).sort()).toEqual([...EXPECTED].sort());
  });

  it.each([
    "select 1 from infra.dead_letters",
    "select 1 from audit.audit_log",
    "select 1 from tenancy.platform_admins",
    "select public_key from devices.devices",
    "select 1 from devices.operator_pins",
    "select 1 from devices.enrollment_codes",
    "select 1 from customers.customers",
    "select 1 from identity.users",
    "update audit.audit_log set reason = 'x'",
    "insert into tenancy.roles (tenant_id, name) values (gen_random_uuid(), 'x')",
    "update tenancy.roles set name = 'x'",
    "insert into tenancy.role_permissions default values",
    "insert into tenancy.memberships default values",
    "update tenancy.memberships set status = 'suspended'",
    "insert into tenancy.platform_admins default values",
    "update inventory.stock_movements set qty = 0",
    "delete from inventory.stock_movements",
  ])("is denied: %s", async (sql) => {
    await expect(inTenant(sql)).rejects.toMatchObject({ code: "42501" });
  });

  it("returns no rows without a tenant", async () => {
    const r = await store.query("select tenant_id from tenancy.tenants");
    expect(r.rows).toEqual([]);
  });

  it("sees and writes only the idempotency keys of its own writes", async () => {
    const insert = `insert into infra.idempotency_keys
        (tenant_id, key, request_hash, status, response_status, response_body, response_headers, expires_at)
      values ($1, $2, 'h', 'completed', 201, '{}', '{}', now() + interval '1 hour')`;
    await admin.query(insert, [tenantId, `${uuidv7()}:api-client-key`]);
    await inTenant(insert, [tenantId, `${uuidv7()}:mcp-own-key`]);
    const r = await inTenant("select key from infra.idempotency_keys");
    expect(r.rows).toEqual([{ key: expect.stringMatching(/:mcp-own-key$/) as string }]);
    await expect(inTenant(insert, [tenantId, `${uuidv7()}:other`])).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("cannot pass the platform policies with app.platform on", async () => {
    await admin.query(
      `insert into billing.subscriptions (tenant_id, id, plan_id, status)
       select $1, uuidv7(), id, 'active' from billing.plans where code = 'trial'`,
      [tenantId],
    );
    const rows = await withPlatformTx(
      store,
      { reason: "role test", requestId: "role-test", actorId: uuidv7() },
      async (tx) => (await tx.query("select tenant_id from billing.subscriptions")).rows,
    );
    expect(rows).toEqual([]);
  });
});
