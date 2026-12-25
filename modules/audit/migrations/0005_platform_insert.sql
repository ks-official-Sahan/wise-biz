-- audit 0005: platform-staff transactions connect as wb_platform (ADR 0051) and append their audit rows there.
-- Insert only, on the same columns as wb_app; tenant_isolation (all roles) still checks app.tenant_id.
-- The role must exist before this runs (docs/architecture/deployment.md).
GRANT USAGE ON SCHEMA audit TO wb_platform;
GRANT INSERT (tenant_id, actor_type, actor_id, action, entity, entity_id, before, after, reason, ip, device_id, request_id) ON audit.audit_log TO wb_platform;
