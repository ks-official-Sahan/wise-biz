-- tenancy 0020: who holds the reserved platform_admin role (P2-09 #25).
--   * A user-level fact, not a tenant role: tenancy.roles refuses the name, and staff may have no tenant. Tenants cannot
--     grant it: wb_app has SELECT only, and the only write path is the ops script (scripts/platform-admin.mts, migrator).
--   * tenant_id stays NULL (the billing.plans pattern). tenant_isolation therefore matches no row for wb_app; the only
--     way in is select_self: a signed-in user reads their OWN live row (withUserTx), which is how the API resolver asks.
--   * ops_manage lets the migrator role run the audited script. History is kept: a revoke sets revoked_at, never deletes.
CREATE TABLE tenancy.platform_admins (
  user_id uuid PRIMARY KEY,
  tenant_id uuid,
  granted_by text NOT NULL CHECK (length(granted_by) BETWEEN 1 AND 200),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by text,
  CONSTRAINT platform_admins_no_tenant CHECK (tenant_id IS NULL)
);

ALTER TABLE tenancy.platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.platform_admins FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenancy.platform_admins
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY select_self ON tenancy.platform_admins FOR SELECT
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid AND revoked_at IS NULL);
CREATE POLICY ops_manage ON tenancy.platform_admins TO wb_migrator USING (true) WITH CHECK (true);

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON tenancy.platform_admins FROM wb_app, wb_worker;
GRANT SELECT ON tenancy.platform_admins TO wb_app;
