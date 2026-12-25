-- tenancy 0023: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
GRANT USAGE ON SCHEMA tenancy TO wb_store_mcp;
-- Membership and permissions, read on every request.
GRANT SELECT (tenant_id, status, permissions_version) ON tenancy.tenants TO wb_store_mcp;
GRANT SELECT (tenant_id, id, user_id, status, branch_ids, created_at) ON tenancy.memberships TO wb_store_mcp;
GRANT SELECT ON tenancy.roles, tenancy.role_permissions, tenancy.settings TO wb_store_mcp;
-- change_staff_role replaces a member's role rows.
GRANT SELECT, INSERT, DELETE ON tenancy.membership_roles TO wb_store_mcp;
-- Reference checks for draft_po and adjust_stock.
GRANT SELECT (tenant_id, id, archived_at) ON tenancy.branches, tenancy.locations TO wb_store_mcp;
