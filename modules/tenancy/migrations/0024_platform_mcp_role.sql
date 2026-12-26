-- tenancy 0024: grants for wb_platform_mcp, the platform MCP server's role (ADR 0056). The role must exist before this
-- runs. No policy of its own: tenant_isolation limits tenants to the tenant of the transaction, and select_self limits
-- platform_admins to the live row of app.user_id.
GRANT USAGE ON SCHEMA tenancy TO wb_platform_mcp;
GRANT SELECT (tenant_id, name, status) ON tenancy.tenants TO wb_platform_mcp;
GRANT SELECT (user_id) ON tenancy.platform_admins TO wb_platform_mcp;
