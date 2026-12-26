-- audit 0008: grants for wb_platform_mcp, the platform MCP server's role (ADR 0056). The role must exist before this runs.

-- CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

-- Insert only, no SELECT.
GRANT USAGE ON SCHEMA audit TO wb_platform_mcp;
GRANT INSERT (tenant_id, actor_type, actor_id, action, entity, entity_id, before, after, reason, ip, device_id, request_id)
  ON audit.audit_log TO wb_platform_mcp;
-- Only platform rows, never a business's trail. The uuid is PLATFORM_AUDIT_SCOPE (modules/infra).
CREATE POLICY platform_mcp_actor ON audit.audit_log AS RESTRICTIVE FOR INSERT TO wb_platform_mcp
  WITH CHECK (actor_type = 'mcp' AND tenant_id = '00000000-0000-7000-8000-000000000000');
