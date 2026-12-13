-- tenancy 0018: grant audit:read to the existing system manager and accountant roles (P0-10a follow-up).
--
-- New tenants get this grant from DEFAULT_ROLE_GRANTS (modules/tenancy/src/domain/business.ts), so a manager or an
-- accountant can read the audit log. audit:export stays owner-only (owner holds every permission already). This brings
-- tenants created before that change in line. This list is frozen here on purpose; later changes to DEFAULT_ROLE_GRANTS
-- need their own migration.
--
-- Same transient pattern as 0013, 0016 and 0017: the migrator is NOBYPASSRLS and FORCE RLS hides every tenant from it,
-- so a SELECT-only policy exposes tenant ids for this transaction and is dropped before commit. Writes happen one tenant
-- at a time with app.tenant_id set, so tenant_isolation WITH CHECK still applies. The permissions_version trigger bumps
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
    SELECT r.tenant_id, r.id, 'audit:read'
    FROM tenancy.roles r
    WHERE r.tenant_id = tid AND r.is_system AND r.name IN ('manager', 'accountant')
    ON CONFLICT (tenant_id, role_id, permission) DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;

DROP POLICY backfill_tenant_ids ON tenancy.tenants;
