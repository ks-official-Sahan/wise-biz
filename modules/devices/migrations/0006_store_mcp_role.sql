-- devices 0006: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.

-- CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

-- suspend_device. No key material: public_key is not in the column list.
GRANT USAGE ON SCHEMA devices TO wb_store_mcp;
GRANT SELECT (id, tenant_id, branch_id, name, platform, app_version, status, status_changed_at, enrolled_at, last_seen_at)
  ON devices.devices TO wb_store_mcp;
GRANT UPDATE (name, branch_id, status, status_changed_at) ON devices.devices TO wb_store_mcp;
-- Suspend only: a pending, revoked or blacklisted device is not updatable (nor lockable) by this role.
CREATE POLICY store_mcp_suspend ON devices.devices AS RESTRICTIVE FOR UPDATE TO wb_store_mcp
  USING (status IN ('active', 'suspended'))
  WITH CHECK (status = 'suspended');
