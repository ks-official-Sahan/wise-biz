-- Dead-letter triage (P2-01e): platform staff list, replay and discard parked events.
--
--   * The event envelope (topic, key, type, version, headers, event_created_at) is stored with the payload, so a replay
--     can rebuild the full EventMessage and the list can filter by event type. Rows parked before this migration are
--     backfilled from infra.outbox while the outbox row survives; the rest stay without a type and cannot be replayed.
--   * status: open -> replayed | discarded. Replay is a REQUEST (replay_requested_at): the worker delivers the stored
--     payload to the one consumer named on the row and flips the status, so the API never runs consumer code.
--   * wb_app reads and triages only inside a platform tx (app.platform = 'on', no tenant): a PERMISSIVE platform policy
--     opens the rows, a RESTRICTIVE policy keeps tenant-scoped sessions of wb_app out (tenant_isolation alone would
--     admit them once SELECT is granted).
-- Index exceptions (cross-tenant staff queries, so tenant_id does not lead): dead_letters_status_idx,
-- dead_letters_failed_idx, dead_letters_replay_idx. The tenant-filtered list uses dead_letters_tenant_status_idx.
ALTER TABLE infra.dead_letters
  ADD COLUMN topic text,
  ADD COLUMN key text,
  ADD COLUMN type text,
  ADD COLUMN version int,
  ADD COLUMN headers jsonb,
  ADD COLUMN event_created_at timestamptz,
  ADD COLUMN status text NOT NULL DEFAULT 'open',
  ADD COLUMN resolved_by uuid,
  ADD COLUMN resolved_at timestamptz,
  ADD COLUMN discard_reason text,
  ADD COLUMN replay_requested_at timestamptz,
  ADD COLUMN replay_requested_by uuid,
  ADD COLUMN replay_reason text,
  ADD CONSTRAINT dead_letters_status_check CHECK (status IN ('open', 'replayed', 'discarded')),
  ADD CONSTRAINT dead_letters_reason_len CHECK (length(discard_reason) <= 500 AND length(replay_reason) <= 500),
  ADD CONSTRAINT dead_letters_discard_reason CHECK (status <> 'discarded' OR btrim(discard_reason) <> '');

-- Backfill the envelope from the outbox (the owner is exempt from FORCE only while it is switched off).
ALTER TABLE infra.dead_letters NO FORCE ROW LEVEL SECURITY;
UPDATE infra.dead_letters d
   SET topic = o.topic, key = o.key, type = o.type, version = o.version, headers = o.headers, event_created_at = o.created_at
  FROM infra.outbox o
 WHERE o.tenant_id = d.tenant_id AND o.id = d.event_id AND d.type IS NULL;
ALTER TABLE infra.dead_letters FORCE ROW LEVEL SECURITY;

CREATE INDEX dead_letters_status_idx ON infra.dead_letters (status, failed_at DESC, id DESC);
CREATE INDEX dead_letters_failed_idx ON infra.dead_letters (failed_at DESC, id DESC);
CREATE INDEX dead_letters_tenant_status_idx ON infra.dead_letters (tenant_id, status, failed_at DESC, id DESC);
CREATE INDEX dead_letters_replay_idx ON infra.dead_letters (replay_requested_at, id)
  WHERE status = 'open' AND replay_requested_at IS NOT NULL;

CREATE POLICY platform_access ON infra.dead_letters FOR ALL TO wb_app
  USING (current_setting('app.platform', true) = 'on' AND coalesce(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (current_setting('app.platform', true) = 'on' AND coalesce(current_setting('app.tenant_id', true), '') = '');
CREATE POLICY platform_only ON infra.dead_letters AS RESTRICTIVE FOR ALL TO wb_app
  USING (current_setting('app.platform', true) = 'on')
  WITH CHECK (current_setting('app.platform', true) = 'on');

GRANT SELECT ON infra.dead_letters TO wb_app;
GRANT UPDATE (status, resolved_by, resolved_at, discard_reason, replay_requested_at, replay_requested_by, replay_reason)
  ON infra.dead_letters TO wb_app;
-- The worker finishes a replay (status) and a re-park resets the triage state.
GRANT UPDATE (status, resolved_by, resolved_at, discard_reason, replay_requested_at, replay_requested_by, replay_reason,
  topic, key, type, version, headers, event_created_at) ON infra.dead_letters TO wb_worker;
