-- audit 0006: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
-- Insert only, no SELECT: no tool reads the audit log.
GRANT USAGE ON SCHEMA audit TO wb_store_mcp;
GRANT INSERT (tenant_id, actor_type, actor_id, action, entity, entity_id, before, after, reason, ip, device_id, request_id)
  ON audit.audit_log TO wb_store_mcp;
