import { join } from "node:path";

import { createPool, loadRegistry, migrate, withTenantTx } from "@wise-biz/db";
import { withPlatformTx } from "@wise-biz/db/platform";
import { uuidv7 } from "@wise-biz/ids";
import { PLATFORM_AUDIT_SCOPE } from "@wise-biz/module-infra";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** Every privilege of wb_platform_mcp. A new grant must show up as a change to this list (ADR 0056). */
const EXPECTED = [
  "audit.audit_log INSERT (action, actor_id, actor_type, after, before, device_id, entity, entity_id, ip, reason, request_id, tenant_id)",
  "billing.entitlement_grants SELECT (created_at, enabled, ends_at, id, key, limit_value, reason, source, starts_at, tenant_id, unlimited)",
  "billing.plans SELECT (code, id, tenant_id)",
  "billing.subscriptions SELECT (plan_id, status, tenant_id, trial_ends_at)",
  "definer identity_api.find_platform_grant",
  "schema audit USAGE",
  "schema billing USAGE",
  "schema identity_api USAGE",
  "schema tenancy USAGE",
  "tenancy.platform_admins SELECT (user_id)",
  "tenancy.tenants SELECT (name, status, tenant_id)",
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
  select r.name, p.priv, has_table_privilege('wb_platform_mcp', r.oid, p.priv) as whole, r.oid
  from rel r cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as p(priv)
)
select name || ' ' || priv as line from tab where whole
union all
select t.name || ' ' || t.priv || ' (' || string_agg(a.attname, ', ' order by a.attname) || ')'
from tab t join pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
where not t.whole and t.priv in ('SELECT','INSERT','UPDATE','REFERENCES')
  and has_column_privilege('wb_platform_mcp', t.oid, a.attnum, t.priv)
group by t.name, t.priv
union all
select 'schema ' || n.nspname || ' ' || p.priv
from pg_namespace n cross join unnest(array['USAGE','CREATE']) as p(priv)
where n.nspname !~ '^pg_' and n.nspname not in ('information_schema', 'public')
  and has_schema_privilege('wb_platform_mcp', n.oid, p.priv)
union all
select 'sequence ' || n.nspname || '.' || c.relname
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where case when c.relkind = 'S' then has_sequence_privilege('wb_platform_mcp', c.oid, 'USAGE,SELECT,UPDATE') end
union all
select 'definer ' || n.nspname || '.' || p.proname
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.prosecdef and p.prorettype <> 'trigger'::regtype and n.nspname !~ '^pg_'
  and has_schema_privilege('wb_platform_mcp', n.oid, 'USAGE') and has_function_privilege('wb_platform_mcp', p.oid, 'EXECUTE')`;

let db: TestDatabase;
let role: pg.Pool;
let admin: pg.Pool;
const tenantId = uuidv7();
const otherId = uuidv7();

const inTenant = (sql: string, params: unknown[] = [], id: string = tenantId) =>
  withTenantTx(role, { tenantId: id, requestId: "role-test" }, (tx) => tx.query(sql, params));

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
  role = createPool(db.url("platform_mcp"), { max: 2 });
  admin = createPool(db.url("admin"), { max: 1 });
  for (const id of [tenantId, otherId]) {
    await admin.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'Role Shop')", [
      id,
    ]);
    await admin.query(
      `insert into billing.subscriptions (tenant_id, id, plan_id, status)
       select $1, uuidv7(), id, 'active' from billing.plans where code = 'trial'`,
      [id],
    );
    await admin.query(
      `insert into billing.entitlement_grants (tenant_id, id, key, source, reason)
       values ($1, uuidv7(), 'mcp.store', 'manual', 'role test')`,
      [id],
    );
  }
}, 180_000);

afterAll(async () => {
  await Promise.all([role.end(), admin.end()]);
  await db.drop();
});

describe("wb_platform_mcp", () => {
  it("is a plain login role with limits", async () => {
    const r = await admin.query(
      `select rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolconnlimit, rolconfig,
              (select count(*)::int from pg_auth_members m where m.member = r.oid) as memberships,
              (select count(*)::int from pg_default_acl d, aclexplode(d.defaclacl) a where a.grantee = r.oid) as defaults
         from pg_roles r where rolname = 'wb_platform_mcp'`,
    );
    expect(r.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolconnlimit: 10,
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
    "select 1 from audit.audit_log",
    "select 1 from identity.users",
    "select 1 from identity.sessions",
    "select 1 from identity.oauth_consents",
    "select 1 from identity.passkey_verifications",
    "select 1 from customers.customers",
    "select 1 from tenancy.memberships",
    "select permissions_version from tenancy.tenants",
    "select granted_by from tenancy.platform_admins",
    "insert into tenancy.tenants (name) values ('x')",
    "update tenancy.tenants set name = 'x'",
    "delete from tenancy.tenants",
    "insert into tenancy.platform_admins default values",
    "update billing.subscriptions set status = 'active'",
    "insert into billing.entitlement_grants default values",
    "delete from billing.entitlement_grants",
    "update audit.audit_log set reason = 'x'",
    "insert into infra.outbox default values",
    "select 1 from infra.platform_flags",
    "update infra.platform_flags set enabled = false",
    "select infra.platform_writes_enabled()",
    "select 1 from infra.dead_letters",
  ])("is denied: %s", async (sql) => {
    await expect(inTenant(sql)).rejects.toMatchObject({ code: "42501" });
  });

  it.each([
    "select tenant_id from tenancy.tenants",
    "select tenant_id from billing.subscriptions",
    "select tenant_id from billing.entitlement_grants",
  ])("reads only the tenant of the transaction: %s", async (sql) => {
    expect((await inTenant(sql)).rows).toEqual([{ tenant_id: tenantId }]);
    const other = await inTenant(`${sql} where tenant_id = $1`, [otherId]);
    expect(other.rows).toEqual([]);
    expect((await role.query(sql)).rows).toEqual([]);
  });

  it("gets nothing more with app.platform on", async () => {
    const rows = await withPlatformTx(
      role,
      { reason: "role test", requestId: "role-test", actorId: uuidv7() },
      async (tx) => (await tx.query("select tenant_id from billing.subscriptions")).rows,
    );
    expect(rows).toEqual([]);
  });

  it("sees only the platform-admin row of app.user_id, and only while it is live", async () => {
    const [mine, theirs] = [uuidv7(), uuidv7()];
    await admin.query(
      `insert into tenancy.platform_admins (user_id, granted_by, reason)
       values ($1, 'test', 'test'), ($2, 'test', 'test')`,
      [mine, theirs],
    );
    const seen = async () => {
      const client = await role.connect();
      try {
        await client.query("begin");
        await client.query("select set_config('app.user_id', $1, true)", [mine]);
        return (
          await client.query<{ user_id: string }>("select user_id from tenancy.platform_admins")
        ).rows;
      } finally {
        await client.query("rollback");
        client.release();
      }
    };
    expect(await seen()).toEqual([{ user_id: mine }]);
    await admin.query(
      "update tenancy.platform_admins set revoked_at = now(), revoked_by = 'test' where user_id = $1",
      [mine],
    );
    expect(await seen()).toEqual([]);
  });

  it("writes audit rows as mcp, under the platform audit scope only", async () => {
    const insert = `insert into audit.audit_log (tenant_id, actor_type, actor_id, action, entity, request_id)
      values ($1, $2, 'a', 'test.x', 'test', 'r')`;
    await inTenant(insert, [PLATFORM_AUDIT_SCOPE, "mcp"], PLATFORM_AUDIT_SCOPE);
    for (const actor of ["user", "system", "device"]) {
      await expect(
        inTenant(insert, [PLATFORM_AUDIT_SCOPE, actor], PLATFORM_AUDIT_SCOPE),
        actor,
      ).rejects.toMatchObject({ code: "42501" });
    }
    await expect(inTenant(insert, [tenantId, "mcp"])).rejects.toMatchObject({ code: "42501" });
  });

  it("has only its restrictive audit policy", async () => {
    const r = await admin.query<{ line: string }>(
      `select tablename || ' ' || cmd || ' ' || permissive || ' ' || policyname as line
         from pg_policies where 'wb_platform_mcp' = any(roles)`,
    );
    expect(r.rows).toEqual([{ line: "audit_log INSERT RESTRICTIVE platform_mcp_actor" }]);
  });
});
