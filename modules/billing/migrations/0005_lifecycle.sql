-- billing 0005: subscription lifecycle job (P2-09 #30).
--   * settings: platform timings (tenant_id NULL, read-only for tenants, same shape as plans). Not constants.
--   * subscriptions.payment_due_at: the due date of the oldest unpaid platform invoice (invoicing, #31, sets it to
--     issue + invoice_due_days and clears it on payment). status_since: when the status last changed by the job.
--     suspension_notice_sent_at: the "3 days before suspension" notice, once per grace period.
--   * due_subscriptions(): ids-only discovery for wb_worker (the orders 0005 pattern); every write is a tenant tx.
CREATE TABLE billing.settings (
  tenant_id uuid,
  key text PRIMARY KEY CHECK (key ~ '^[a-z_]{1,40}$'),
  value integer NOT NULL CHECK (value >= 0),
  CONSTRAINT settings_platform_ck CHECK (tenant_id IS NULL)
);
INSERT INTO billing.settings (key, value) VALUES
  ('invoice_due_days', 7), ('past_due_days', 3), ('grace_days', 14), ('suspension_notice_days', 3);
ALTER TABLE billing.settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.settings
  USING (tenant_id IS NULL OR tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT ON billing.settings TO wb_app, wb_worker;

ALTER TABLE billing.subscriptions
  ADD COLUMN payment_due_at timestamptz,
  ADD COLUMN status_since timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN suspension_notice_sent_at timestamptz;

GRANT SELECT ON billing.subscriptions TO wb_worker;
GRANT UPDATE (status, status_since, suspension_notice_sent_at) ON billing.subscriptions TO wb_worker;

-- Partial indexes: each is the scan's access path for one lifecycle step.
CREATE INDEX subscriptions_trial_end_idx ON billing.subscriptions (trial_ends_at) WHERE status = 'trialing';
CREATE INDEX subscriptions_due_idx ON billing.subscriptions (payment_due_at)
  WHERE status = 'active' AND payment_due_at IS NOT NULL;
CREATE INDEX subscriptions_dunning_idx ON billing.subscriptions (status_since) WHERE status IN ('past_due', 'grace');

CREATE POLICY worker_scan ON billing.subscriptions FOR SELECT TO wb_migrator
  USING (current_setting('billing.worker_scan', true) = 'on');

CREATE FUNCTION billing.due_subscriptions(p_now timestamptz, p_limit integer)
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
        OR (s.status = 'active' AND s.payment_due_at <= p_now)
        OR (s.status = 'past_due' AND s.status_since + make_interval(days => pd) <= p_now)
        OR (s.status = 'grace' AND (s.status_since + make_interval(days => gd) <= p_now
            OR (s.suspension_notice_sent_at IS NULL AND s.status_since + make_interval(days => gd - nd) <= p_now)))
     ORDER BY s.tenant_id LIMIT p_limit;
  PERFORM set_config('billing.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION billing.due_subscriptions(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.due_subscriptions(timestamptz, integer) TO wb_worker;
