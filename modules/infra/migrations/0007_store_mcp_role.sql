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
  USING (key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:mcp-')
  WITH CHECK (key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:mcp-');
-- Only the events the Store tools' commands emit, with an envelope that agrees with the row.
CREATE POLICY store_mcp_events ON infra.outbox AS RESTRICTIVE FOR INSERT TO wb_store_mcp
  WITH CHECK (
    (topic, type) IN (
      ('pricing', 'pricing.price.changed'),
      ('pricing', 'pricing.promotion.archived'),
      ('inventory', 'inventory.movement.recorded'),
      ('inventory', 'inventory.balance.negative'),
      ('tenancy.tenant', 'tenancy.member.roles_changed'),
      ('devices.device', 'devices.device.status_changed'),
      ('theming', 'theming.theme.published'))
    AND payload ->> 'type' = type
    AND payload ->> 'tenantId' = tenant_id::text
    AND (NOT coalesce(payload -> 'data' ? 'tenantId', false) OR payload -> 'data' ->> 'tenantId' = tenant_id::text));
