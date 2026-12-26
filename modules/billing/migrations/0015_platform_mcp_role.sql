-- billing 0015: grants for wb_platform_mcp, the platform MCP server's role (ADR 0056). The role must exist before this
-- runs. Exactly what lookup_tenant returns; the tenant_isolation policies scope the rows.
GRANT USAGE ON SCHEMA billing TO wb_platform_mcp;
GRANT SELECT (id, tenant_id, code) ON billing.plans TO wb_platform_mcp;
GRANT SELECT (tenant_id, plan_id, status, trial_ends_at) ON billing.subscriptions TO wb_platform_mcp;
GRANT SELECT (tenant_id, id, key, enabled, limit_value, unlimited, source, reason, starts_at, ends_at, created_at)
  ON billing.entitlement_grants TO wb_platform_mcp;
