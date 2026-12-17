-- billing 0010: code-review fixes for P2-09 (#21).
--   * past due starts the day AFTER the due date: due_subscriptions() scans payment_due_at + 1 day (0005 stays as shipped); the scan stays on subscriptions_due_idx.
--   * manual_hold: a by-hand suspension that a payment does not lift (only a platform reactivation does).
--   * grant_notices: one row per (grant, kind) so the grant-expiry job is idempotent without touching grant rows
--     (a grant UPDATE would bump entitlements_version through the grants trigger). kind: expiring | lapsed.
--   * due_grant_notices(): ids-only cross-tenant discovery for wb_worker, same pattern as the other scans.
--   * settings: platform staff may UPDATE the value of a platform row (vat_rate_bps, lifecycle days, grant notice lead).
ALTER TABLE billing.subscriptions ADD COLUMN manual_hold boolean NOT NULL DEFAULT false;
GRANT UPDATE (manual_hold) ON billing.subscriptions TO wb_app, wb_worker;
GRANT UPDATE (entitlements_version, updated_at) ON billing.subscriptions TO wb_worker;

CREATE OR REPLACE FUNCTION billing.due_subscriptions(p_now timestamptz, p_limit integer)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing, pg_temp AS $$
DECLARE
  pd integer; gd integer; nd integer;
BEGIN
  IF p_now IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RETURN;
  END IF;
  SELECT coalesce(max(value) FILTER (WHERE key = 'past_due_days'), 3),
         coalesce(max(value) FILTER (WHERE key = 'grace_days'), 14),
         coalesce(max(value) FILTER (WHERE key = 'suspension_notice_days'), 3)
    INTO pd, gd, nd FROM billing.settings;
  PERFORM set_config('billing.worker_scan', 'on', true);
  RETURN QUERY
    SELECT s.tenant_id FROM billing.subscriptions s
     WHERE (s.status = 'trialing' AND s.trial_ends_at <= p_now)
        OR (s.status = 'active' AND s.payment_due_at <= p_now - interval '1 day')
        OR (s.status = 'past_due' AND s.status_since + make_interval(days => pd) <= p_now)
        OR (s.status = 'grace' AND (s.status_since + make_interval(days => gd) <= p_now
            OR (s.suspension_notice_sent_at IS NULL AND s.status_since + make_interval(days => gd - nd) <= p_now)))
     ORDER BY s.tenant_id LIMIT p_limit;
  PERFORM set_config('billing.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION billing.due_subscriptions(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.due_subscriptions(timestamptz, integer) TO wb_worker;

-- Platform settings write. The tenant policy cannot match tenant_id NULL, so platform staff get their own UPDATE policy.
CREATE POLICY platform_write ON billing.settings FOR UPDATE
  USING (tenant_id IS NULL AND current_setting('app.platform', true) = 'on'
    AND coalesce(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id IS NULL AND current_setting('app.platform', true) = 'on'
    AND coalesce(current_setting('app.tenant_id', true), '') = '');
GRANT UPDATE (value) ON billing.settings TO wb_app;

-- settings is FORCE RLS: lift it for this one seed insert, then restore (as 0007 does).
ALTER TABLE billing.settings NO FORCE ROW LEVEL SECURITY;
INSERT INTO billing.settings (key, value) VALUES ('grant_notice_days', 7);
ALTER TABLE billing.settings FORCE ROW LEVEL SECURITY;

CREATE TABLE billing.grant_notices (
  tenant_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('expiring', 'lapsed')),
  sent_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grant_notices_pkey PRIMARY KEY (tenant_id, grant_id, kind)
);
GRANT SELECT, INSERT ON billing.grant_notices TO wb_worker;

CREATE POLICY grant_scan ON billing.entitlement_grants FOR SELECT TO wb_migrator
  USING (current_setting('billing.grant_scan', true) = 'on');

-- Grants that ended before this migration are already over: mark them lapsed so the first run does not flood events.
SELECT set_config('billing.grant_scan', 'on', true);
INSERT INTO billing.grant_notices (tenant_id, grant_id, kind)
SELECT tenant_id, id, 'lapsed' FROM billing.entitlement_grants WHERE ends_at IS NOT NULL AND ends_at <= now();
SELECT set_config('billing.grant_scan', '', true);

ALTER TABLE billing.grant_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.grant_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.grant_notices
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);


-- Scan access path: only grants that can still end are indexed.
CREATE INDEX entitlement_grants_ends_idx ON billing.entitlement_grants (ends_at) WHERE ends_at IS NOT NULL;
CREATE POLICY grant_scan ON billing.grant_notices FOR SELECT TO wb_migrator
  USING (current_setting('billing.grant_scan', true) = 'on');

-- Tenants with a grant to announce: ending within p_lead_days and not yet told, or already ended and not yet lapsed.
CREATE FUNCTION billing.due_grant_notices(p_now timestamptz, p_lead_days integer, p_limit integer)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing, pg_temp AS $$
BEGIN
  IF p_now IS NULL OR p_lead_days IS NULL OR p_lead_days < 0 OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RETURN;
  END IF;
  PERFORM set_config('billing.grant_scan', 'on', true);
  RETURN QUERY
    SELECT DISTINCT g.tenant_id FROM billing.entitlement_grants g
     WHERE g.ends_at IS NOT NULL AND g.ends_at <= p_now + make_interval(days => p_lead_days)
       AND NOT EXISTS (
         SELECT 1 FROM billing.grant_notices n
          WHERE n.tenant_id = g.tenant_id AND n.grant_id = g.id
            AND n.kind = CASE WHEN g.ends_at <= p_now THEN 'lapsed' ELSE 'expiring' END)
     LIMIT p_limit;
  PERFORM set_config('billing.grant_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION billing.due_grant_notices(timestamptz, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.due_grant_notices(timestamptz, integer, integer) TO wb_worker;

