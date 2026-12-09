-- tenancy 0012: grant customers:merge to the existing system manager role (P2-05d, ADR 0028).
--
-- New tenants get it from DEFAULT_ROLE_GRANTS (modules/tenancy/src/domain/business.ts). Owner holds every permission
-- already; no other system role gets merge. Same mechanics, safety and lock notes as 0011: a transient SELECT-only
-- wb_migrator policy lists tenant ids, writes run one tenant at a time with app.tenant_id set, the policy is dropped in
-- this transaction, and re-running adds and bumps nothing.

CREATE POLICY backfill_tenant_ids ON tenancy.tenants FOR SELECT TO wb_migrator USING (true);

DO $$
DECLARE
  ids uuid[];
  tid uuid;
BEGIN
  SELECT coalesce(array_agg(tenant_id ORDER BY tenant_id), '{}') INTO ids FROM tenancy.tenants;
  FOREACH tid IN ARRAY ids LOOP
    PERFORM set_config('app.tenant_id', tid::text, true);
    INSERT INTO tenancy.role_permissions (tenant_id, role_id, permission)
    SELECT r.tenant_id, r.id, 'customers:merge'
    FROM tenancy.roles r
    WHERE r.tenant_id = tid AND r.is_system AND r.name = 'manager'
    ON CONFLICT (tenant_id, role_id, permission) DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;

DROP POLICY backfill_tenant_ids ON tenancy.tenants;
