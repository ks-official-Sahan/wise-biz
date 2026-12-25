-- audit 0007: before-images of restorable platform writes (ADR 0054). Append-only, 90-day retention.
--   wb_platform INSERTs and SELECTs; nobody UPDATEs; wb_worker may only DELETE rows older than 90 days (database time).
--   The nil UUID tenant_id is the platform scope (global edits).

SET LOCAL lock_timeout = '5s';

CREATE TABLE audit.snapshots (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (btrim(kind) <> '' AND length(kind) <= 100),
  actor_id text NOT NULL CHECK (btrim(actor_id) <> '' AND length(actor_id) <= 200),
  request_id text NOT NULL CHECK (btrim(request_id) <> '' AND length(request_id) <= 200),
  restored_from uuid,
  -- Link to the audit row, no foreign key (audit_log is partitioned). audit_at is the transaction's now(), the value
  -- audit_log's insert trigger forces into `at`. Verified on read by audit.snapshot_linked().
  audit_at timestamptz NOT NULL DEFAULT now(),
  audit_public_id uuid NOT NULL,
  payload bytea NOT NULL CHECK (octet_length(payload) <= 262144),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT snapshots_pkey PRIMARY KEY (tenant_id, id)
);
-- Retention prune across tenants.
CREATE INDEX snapshots_created_idx ON audit.snapshots (created_at);

CREATE TRIGGER snapshots_no_update BEFORE UPDATE ON audit.snapshots
  FOR EACH ROW EXECUTE FUNCTION audit.reject_mutation();

ALTER TABLE audit.snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit.snapshots
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY worker_prune_select ON audit.snapshots FOR SELECT TO wb_worker USING (true);
CREATE POLICY worker_prune_delete ON audit.snapshots FOR DELETE TO wb_worker USING (true);
-- RESTRICTIVE: also holds when the worker sets app.tenant_id and so matches tenant_isolation.
CREATE POLICY worker_expired_only ON audit.snapshots AS RESTRICTIVE TO wb_worker
  USING (created_at < now() - interval '90 days');

-- Default privileges hand wb_app DML on new tables: revoke, then grant back exactly what is needed.
REVOKE ALL ON audit.snapshots FROM PUBLIC, wb_app, wb_worker, wb_chainer;
GRANT SELECT ON audit.snapshots TO wb_platform;
GRANT INSERT (tenant_id, id, kind, actor_id, request_id, restored_from, audit_public_id, payload)
  ON audit.snapshots TO wb_platform;
GRANT DELETE ON audit.snapshots TO wb_worker;
GRANT SELECT (created_at) ON audit.snapshots TO wb_worker;

-- wb_platform generates the audit row's public_id itself: it has no SELECT on the log, so RETURNING is closed to it.
GRANT INSERT (public_id) ON audit.audit_log TO wb_platform;

-- Does the audit row a snapshot names carry that snapshot's id and payload hash? Returns only a boolean, so wb_platform
-- needs no SELECT on audit_log. The owner is under FORCE RLS too: the caller's app.tenant_id still applies.
CREATE FUNCTION audit.snapshot_linked(p_snapshot_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
      FROM audit.snapshots s
      JOIN audit.audit_log a ON a.tenant_id = s.tenant_id AND a.at = s.audit_at AND a.public_id = s.audit_public_id
     WHERE s.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND s.id = p_snapshot_id
       AND a.after->>'snapshotId' = s.id::text
       AND a.after->>'snapshotHash' = encode(sha256(s.payload), 'hex'))
$$;
REVOKE ALL ON FUNCTION audit.snapshot_linked(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit.snapshot_linked(uuid) TO wb_platform;
