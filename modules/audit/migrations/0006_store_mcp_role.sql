-- audit 0006: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.

-- CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

-- Insert only, no SELECT: no tool reads the audit log.
GRANT USAGE ON SCHEMA audit TO wb_store_mcp;
GRANT INSERT (tenant_id, actor_type, actor_id, action, entity, entity_id, before, after, reason, ip, device_id, request_id)
  ON audit.audit_log TO wb_store_mcp;
CREATE POLICY store_mcp_actor ON audit.audit_log AS RESTRICTIVE FOR INSERT TO wb_store_mcp
  WITH CHECK (actor_type = 'mcp');
