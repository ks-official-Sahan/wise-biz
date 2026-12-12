-- tenancy 0015: grant the payments:* permissions to existing system roles (P2-08a, ADR 0032).
--
-- New tenants get these grants from DEFAULT_ROLE_GRANTS (modules/tenancy/src/domain/business.ts). This brings tenants
-- created before that change in line: manager gets payments:read, payments:write and payments:refund; supervisor and
-- cashier get payments:read and payments:write; accountant gets payments:read. Owner holds every permission already.
-- This list is frozen here on purpose; later changes to DEFAULT_ROLE_GRANTS need their own migration.
--
-- Same transient pattern as 0013: the migrator is NOBYPASSRLS and FORCE RLS hides every tenant from it, so a
-- SELECT-only policy exposes tenant ids for this transaction and is dropped before commit. Writes happen one tenant at
-- a time with app.tenant_id set, so tenant_isolation WITH CHECK still applies. The permissions_version trigger bumps
-- each tenant that gained a grant exactly once (ADR 0010).
--
-- Safety: only is_system roles with the exact names above are matched, so custom roles are never read or written.
-- Re-running adds nothing (ON CONFLICT on role_permissions_role_permission_key) and bumps nothing.

CREATE POLICY backfill_tenant_ids ON tenancy.tenants FOR SELECT TO wb_migrator USING (true);

DO $$
DECLARE
  ids uuid[];
  tid uuid;
BEGIN
  -- Collect the ids first: changing app.tenant_id must not happen under a live cursor.
  SELECT coalesce(array_agg(tenant_id ORDER BY tenant_id), '{}') INTO ids FROM tenancy.tenants;
  FOREACH tid IN ARRAY ids LOOP
    PERFORM set_config('app.tenant_id', tid::text, true);
    INSERT INTO tenancy.role_permissions (tenant_id, role_id, permission)
    SELECT r.tenant_id, r.id, g.permission
    FROM tenancy.roles r
    JOIN (VALUES
      ('manager', 'payments:read'),
      ('manager', 'payments:write'),
      ('manager', 'payments:refund'),
      ('supervisor', 'payments:read'),
      ('supervisor', 'payments:write'),
      ('cashier', 'payments:read'),
      ('cashier', 'payments:write'),
      ('accountant', 'payments:read')
    ) AS g(role_name, permission) ON g.role_name = r.name
    WHERE r.tenant_id = tid AND r.is_system
    ON CONFLICT (tenant_id, role_id, permission) DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;

DROP POLICY backfill_tenant_ids ON tenancy.tenants;
