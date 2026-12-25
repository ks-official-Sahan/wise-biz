-- infra 0006: restrict platform policies to wb_platform (ADR 0051). The role must exist before this runs.

-- ALTER/CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

ALTER POLICY platform_access ON infra.dead_letters TO wb_platform;
ALTER POLICY platform_only ON infra.dead_letters TO wb_platform;
-- wb_app has no dead-letter access at all: the revoke below is the rule, this policy holds if a grant ever returns.
CREATE POLICY no_app_access ON infra.dead_letters AS RESTRICTIVE FOR ALL TO wb_app USING (false) WITH CHECK (false);
REVOKE ALL ON infra.dead_letters FROM wb_app;

GRANT USAGE ON SCHEMA infra TO wb_platform;
GRANT SELECT ON infra.dead_letters TO wb_platform;
GRANT UPDATE (status, resolved_by, resolved_at, discard_reason, replay_requested_at, replay_requested_by, replay_reason)
  ON infra.dead_letters TO wb_platform;
-- A plan edit publishes its events, and a triage batch records its idempotency key, in the platform transaction.
GRANT INSERT (tenant_id, id, topic, key, type, version, payload, headers) ON infra.outbox TO wb_platform;
-- Triage batches use one fixed scope (dead-letters.ts PLATFORM_SCOPE): no tenant's stored responses.
CREATE POLICY platform_scope ON infra.idempotency_keys AS RESTRICTIVE FOR ALL TO wb_platform
  USING (tenant_id = '00000000-0000-0000-0000-000000000000')
  WITH CHECK (tenant_id = '00000000-0000-0000-0000-000000000000');
GRANT SELECT, INSERT ON infra.idempotency_keys TO wb_platform;
GRANT UPDATE (request_hash, status, response_status, response_body, response_headers, created_at, expires_at)
  ON infra.idempotency_keys TO wb_platform;
