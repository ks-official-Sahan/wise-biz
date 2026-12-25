-- billing 0013: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
-- Entitlement and suspension reads.
GRANT USAGE ON SCHEMA billing TO wb_store_mcp;
GRANT SELECT (id, tenant_id, code, name) ON billing.plans TO wb_store_mcp;
GRANT SELECT ON billing.plan_features TO wb_store_mcp;
GRANT SELECT (tenant_id, plan_id, status, trial_ends_at, current_period_end, entitlements_version)
  ON billing.subscriptions TO wb_store_mcp;
GRANT SELECT (tenant_id, key, enabled, limit_value, unlimited, starts_at, ends_at)
  ON billing.entitlement_grants TO wb_store_mcp;
