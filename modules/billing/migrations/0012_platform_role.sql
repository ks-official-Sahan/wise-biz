-- billing 0012: restrict platform policies to wb_platform (ADR 0051). The role must exist before this runs.
-- The tenant_isolation policies apply to every role, so the tenant-scoped half of a platform transaction needs grants
-- only, no new policy.

-- ALTER/CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

ALTER POLICY platform_write ON billing.plan_features TO wb_platform;
ALTER POLICY platform_write ON billing.plan_prices TO wb_platform;
ALTER POLICY platform_write ON billing.plan_unit_prices TO wb_platform;
ALTER POLICY platform_write ON billing.settings TO wb_platform;
ALTER POLICY platform_read ON billing.subscriptions TO wb_platform;

-- wb_app wrote these only for platform staff. Table level on purpose: tables created after 0001 also carry the default
-- DML privileges, so revoking a column alone would change nothing. SELECT stays (tenants read plans and prices).
REVOKE INSERT, UPDATE, DELETE ON billing.plan_features, billing.plan_prices, billing.plan_unit_prices, billing.settings
  FROM wb_app;

GRANT USAGE ON SCHEMA billing TO wb_platform;
GRANT SELECT ON billing.plans TO wb_platform;
GRANT SELECT, INSERT, DELETE ON billing.plan_features, billing.plan_prices TO wb_platform;
GRANT SELECT, INSERT ON billing.plan_unit_prices TO wb_platform;
GRANT UPDATE (amount_minor) ON billing.plan_unit_prices TO wb_platform;
GRANT SELECT ON billing.settings TO wb_platform;
GRANT UPDATE (value) ON billing.settings TO wb_platform;
GRANT SELECT (tenant_id, plan_id, entitlements_version) ON billing.subscriptions TO wb_platform;
GRANT UPDATE (entitlements_version, updated_at) ON billing.subscriptions TO wb_platform;
