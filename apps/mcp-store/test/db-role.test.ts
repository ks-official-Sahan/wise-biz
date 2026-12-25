import { randomBytes } from "node:crypto";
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

  it("has only restrictive policies of its own, listed here", async () => {
    const r = await admin.query<{ line: string; permissive: string }>(
      `select schemaname || '.' || tablename || ' ' || cmd || ' ' || policyname
              || coalesce(' using ' || qual, '') || coalesce(' check ' || with_check, '') as line, permissive
         from pg_policies where 'wb_store_mcp' = any(roles) order by schemaname, tablename, policyname`,
    );
    expect(r.rows.every((x) => x.permissive === "RESTRICTIVE")).toBe(true);
    expect(r.rows.map((x) => x.line.replaceAll(/\s+/g, " "))).toMatchInlineSnapshot(`
      [
        "audit.audit_log INSERT store_mcp_actor check (actor_type = 'mcp'::text)",
        "devices.devices UPDATE store_mcp_suspend using (status = ANY (ARRAY['active'::text, 'suspended'::text])) check (status = 'suspended'::text)",
        "infra.idempotency_keys ALL store_mcp_keys using (key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:mcp-'::text) check (key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:mcp-'::text)",
        "infra.outbox INSERT store_mcp_events check (((((((((topic = 'pricing'::text) AND (type = 'pricing.price.changed'::text)) OR ((topic = 'pricing'::text) AND (type = 'pricing.promotion.archived'::text))) OR ((topic = 'inventory'::text) AND (type = 'inventory.movement.recorded'::text))) OR ((topic = 'inventory'::text) AND (type = 'inventory.balance.negative'::text))) OR ((topic = 'tenancy.tenant'::text) AND (type = 'tenancy.member.roles_changed'::text))) OR ((topic = 'devices.device'::text) AND (type = 'devices.device.status_changed'::text))) OR ((topic = 'theming'::text) AND (type = 'theming.theme.published'::text))) AND ((payload ->> 'type'::text) = type) AND ((payload ->> 'tenantId'::text) = (tenant_id)::text) AND ((NOT COALESCE(((payload -> 'data'::text) ? 'tenantId'::text), false)) OR (((payload -> 'data'::text) ->> 'tenantId'::text) = (tenant_id)::text)))",
        "pricing.promotions UPDATE store_mcp_archive_promotion check (status = 'archived'::text)",
        "pricing.promotions INSERT store_mcp_draft_promotion check (status = 'draft'::text)",
        "procurement.po_lines DELETE store_mcp_draft_lines_delete using (EXISTS ( SELECT 1 FROM procurement.purchase_orders p WHERE ((p.tenant_id = po_lines.tenant_id) AND (p.id = po_lines.purchase_order_id) AND (p.status = 'draft'::text))))",
        "procurement.po_lines INSERT store_mcp_draft_lines_insert check (EXISTS ( SELECT 1 FROM procurement.purchase_orders p WHERE ((p.tenant_id = po_lines.tenant_id) AND (p.id = po_lines.purchase_order_id) AND (p.status = 'draft'::text))))",
        "procurement.purchase_orders INSERT store_mcp_draft_po check (status = 'draft'::text)",
        "tenancy.membership_roles DELETE store_mcp_no_owner_delete using (EXISTS ( SELECT 1 FROM tenancy.roles r WHERE ((r.tenant_id = membership_roles.tenant_id) AND (r.id = membership_roles.role_id) AND (r.name <> 'owner'::text))))",
        "tenancy.membership_roles INSERT store_mcp_no_owner_insert check (EXISTS ( SELECT 1 FROM tenancy.roles r WHERE ((r.tenant_id = membership_roles.tenant_id) AND (r.id = membership_roles.role_id) AND (r.name <> 'owner'::text))))",
      ]
    `);
  });

  const event = (over: { tenantId?: string; type?: string; data?: object } = {}, type: string) => ({
    type: over.type ?? type,
    tenantId: over.tenantId ?? tenantId,
    ...(over.data !== undefined && { data: over.data }),
  });
  const publish = (topic: string, type: string, payload: object) =>
    inTenant(
      `insert into infra.outbox (tenant_id, id, topic, key, type, version, payload, headers)
       values ($1, uuidv7(), $2, 'k', $3, 1, $4::jsonb, '{}')`,
      [tenantId, topic, type, JSON.stringify(payload)],
    );
  const EMITTED = [
    ["pricing", "pricing.price.changed"],
    ["pricing", "pricing.promotion.archived"],
    ["inventory", "inventory.movement.recorded"],
    ["inventory", "inventory.balance.negative"],
    ["tenancy.tenant", "tenancy.member.roles_changed"],
    ["devices.device", "devices.device.status_changed"],
    ["theming", "theming.theme.published"],
  ] as const;

  it.each(EMITTED)("publishes %s %s", async (topic, type) => {
    await publish(topic, type, event({ data: {} }, type));
    await publish(topic, type, event({ data: { tenantId } }, type));
    await publish(topic, type, event({}, type));
  });

  it.each([
    ["a billing event", "billing", "billing.entitlements.changed", {}],
    ["a sales event", "sales", "sales.sale.completed", {}],
    ["an emitted type on another topic", "billing", "pricing.price.changed", {}],
    ["a payload of another type", "pricing", "pricing.price.changed", { type: "billing.x" }],
    ["a payload of another tenant", "pricing", "pricing.price.changed", { tenantId: uuidv7() }],
    [
      "data of another tenant",
      "tenancy.tenant",
      "tenancy.member.roles_changed",
      { data: { tenantId: uuidv7() } },
    ],
  ])("cannot publish %s", async (_what, topic, type, over) => {
    await expect(publish(topic, type, event(over, type))).rejects.toMatchObject({ code: "42501" });
  });

  it("neither gives nor takes the owner role", async () => {
    const [owner, cashier, member] = [uuidv7(), uuidv7(), uuidv7()];
    await admin.query(
      `insert into tenancy.roles (tenant_id, id, name) values ($1, $2, 'owner'), ($1, $3, 'cashier')`,
      [tenantId, owner, cashier],
    );
    await admin.query(
      "insert into tenancy.memberships (tenant_id, id, user_id) values ($1, $2, $3)",
      [tenantId, member, uuidv7()],
    );
    const give = `insert into tenancy.membership_roles (tenant_id, membership_id, role_id)
                  values ($1, $2, $3)`;
    await expect(inTenant(give, [tenantId, member, owner])).rejects.toMatchObject({
      code: "42501",
    });
    await admin.query(give, [tenantId, member, owner]);
    await inTenant(give, [tenantId, member, cashier]);
    const removed = await inTenant(
      "delete from tenancy.membership_roles where membership_id = $1",
      [member],
    );
    expect(removed.rowCount).toBe(1);
    const left = await admin.query(
      "select role_id from tenancy.membership_roles where membership_id = $1",
      [member],
    );
    expect(left.rows).toEqual([{ role_id: owner }]);
  });

  it("only suspends a device that is active or already suspended", async () => {
    const statuses = ["active", "suspended", "pending", "revoked", "blacklisted"];
    const ids = new Map(statuses.map((s) => [s, uuidv7()]));
    for (const [status, id] of ids) {
      await admin.query(
        `insert into devices.devices (id, tenant_id, branch_id, name, platform, app_version, status, public_key,
           enrolled_by) values ($1, $2, $3, 'Till', 'android', '1', $4, $5, $3)`,
        [id, tenantId, uuidv7(), status, randomBytes(32)],
      );
    }
    const set = (from: string, to: string) =>
      inTenant("update devices.devices set status = $2 where id = $1", [ids.get(from), to]);
    for (const from of ["pending", "revoked", "blacklisted"]) {
      expect((await set(from, "suspended")).rowCount, from).toBe(0);
      expect((await set(from, "active")).rowCount, from).toBe(0);
    }
    await expect(set("suspended", "active")).rejects.toMatchObject({ code: "42501" });
    await expect(set("active", "revoked")).rejects.toMatchObject({ code: "42501" });
    expect((await set("active", "suspended")).rowCount).toBe(1);
    const after = await admin.query<{ id: string; status: string }>(
      "select id, status from devices.devices where tenant_id = $1",
      [tenantId],
    );
    const now = new Map(after.rows.map((x) => [x.id, x.status]));
    expect(statuses.map((s) => now.get(ids.get(s) ?? ""))).toEqual([
      "suspended",
      "suspended",
      "pending",
      "revoked",
      "blacklisted",
    ]);
  });

  it("creates purchase orders and their lines in draft only", async () => {
    const supplier = uuidv7();
    await admin.query(
      `insert into procurement.suppliers (tenant_id, id, name, currency) values ($1, $2, 'S', 'USD')`,
      [tenantId, supplier],
    );
    let no = 0;
    const order = (pool: (sql: string, p: unknown[]) => Promise<unknown>, status: string) => {
      const id = uuidv7();
      no += 1;
      return pool(
        `insert into procurement.purchase_orders (tenant_id, id, po_no, supplier_id, branch_id, location_id,
           currency, status, created_by) values ($1, $2, $3, $4, $2, $2, 'USD', $5, $2)`,
        [tenantId, id, no, supplier, status],
      ).then(() => id);
    };
    const addLine = `insert into procurement.po_lines (tenant_id, purchase_order_id, line, variant_id,
      ordered_qty, unit_cost_minor) values ($1, $2, $3, $4, 1, 1)`;
    await expect(order(inTenant, "sent")).rejects.toMatchObject({ code: "42501" });
    const draft = await order(inTenant, "draft");
    const sent = await order((sql, p) => admin.query(sql, p), "sent");
    await inTenant(addLine, [tenantId, draft, 1, uuidv7()]);
    await expect(inTenant(addLine, [tenantId, sent, 1, uuidv7()])).rejects.toMatchObject({
      code: "42501",
    });
    await admin.query(addLine, [tenantId, sent, 1, uuidv7()]);
    const del = "delete from procurement.po_lines where purchase_order_id = $1";
    expect((await inTenant(del, [sent])).rowCount).toBe(0);
    expect((await inTenant(del, [draft])).rowCount).toBe(1);
  });

  it("creates promotions as drafts and only archives them", async () => {
    const insert = `insert into pricing.promotions (tenant_id, id, name, status, target, effect, published_at)
      values ($1, $2, 'P', $3, '{}', '{}', case when $3 = 'published' then now() end)`;
    await expect(inTenant(insert, [tenantId, uuidv7(), "published"])).rejects.toMatchObject({
      code: "42501",
    });
    const id = uuidv7();
    await inTenant(insert, [tenantId, id, "draft"]);
    const to = (status: string) =>
      inTenant(
        `update pricing.promotions set status = $2,
           published_at = case when $2 = 'published' then now() end where id = $1`,
        [id, status],
      );
    await expect(to("published")).rejects.toMatchObject({ code: "42501" });
    expect((await to("archived")).rowCount).toBe(1);
  });

  it("writes audit rows as mcp only", async () => {
    const insert = `insert into audit.audit_log (tenant_id, actor_type, actor_id, action, entity, request_id)
      values ($1, $2, 'a', 'test.x', 'test', 'r')`;
    await inTenant(insert, [tenantId, "mcp"]);
    for (const actor of ["user", "system", "device"]) {
      await expect(inTenant(insert, [tenantId, actor]), actor).rejects.toMatchObject({
        code: "42501",
      });
    }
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
    await admin.query(insert, [tenantId, `${uuidv7()}:x:mcp-inside`]);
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
