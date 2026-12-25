-- infra 0007: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
-- CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

-- Outbox and idempotency of a confirmed write. No dead-letter access.
GRANT USAGE ON SCHEMA infra TO wb_store_mcp;
GRANT INSERT (tenant_id, id, topic, key, type, version, payload, headers) ON infra.outbox TO wb_store_mcp;
GRANT SELECT, INSERT ON infra.idempotency_keys TO wb_store_mcp;
GRANT UPDATE (request_hash, status, response_status, response_body, response_headers, created_at, expires_at)
  ON infra.idempotency_keys TO wb_store_mcp;
-- Only keys shaped like its own writes (`<userId>:mcp-...`, apps/mcp-store/src/command.ts). An API client picks its
-- own key suffix, so one that starts with `mcp-` is visible too.
CREATE POLICY store_mcp_keys ON infra.idempotency_keys AS RESTRICTIVE FOR ALL TO wb_store_mcp
  USING (key LIKE '%:mcp-%') WITH CHECK (key LIKE '%:mcp-%');
