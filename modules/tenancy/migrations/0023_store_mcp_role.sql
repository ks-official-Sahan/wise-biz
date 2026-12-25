-- tenancy 0023: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.

-- CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

GRANT USAGE ON SCHEMA tenancy TO wb_store_mcp;
-- Membership and permissions, read on every request.
GRANT SELECT (tenant_id, status, permissions_version) ON tenancy.tenants TO wb_store_mcp;
GRANT SELECT (tenant_id, id, user_id, status, branch_ids, created_at) ON tenancy.memberships TO wb_store_mcp;
GRANT SELECT ON tenancy.roles, tenancy.role_permissions, tenancy.settings TO wb_store_mcp;
-- change_staff_role replaces a member's role rows.
GRANT SELECT, INSERT, DELETE ON tenancy.membership_roles TO wb_store_mcp;
-- Reference checks for draft_po and adjust_stock.
GRANT SELECT (tenant_id, id, archived_at) ON tenancy.branches, tenancy.locations TO wb_store_mcp;
-- The owner role is granted and removed in the console only. A delete leaves owner rows alone without an error.
CREATE POLICY store_mcp_no_owner_insert ON tenancy.membership_roles AS RESTRICTIVE FOR INSERT TO wb_store_mcp
  WITH CHECK (EXISTS (
    SELECT 1 FROM tenancy.roles r
    WHERE r.tenant_id = membership_roles.tenant_id AND r.id = membership_roles.role_id AND r.name <> 'owner'));
CREATE POLICY store_mcp_no_owner_delete ON tenancy.membership_roles AS RESTRICTIVE FOR DELETE TO wb_store_mcp
  USING (EXISTS (
    SELECT 1 FROM tenancy.roles r
    WHERE r.tenant_id = membership_roles.tenant_id AND r.id = membership_roles.role_id AND r.name <> 'owner'));
