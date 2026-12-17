-- billing 0006: scheduled downgrade at period end (P2-09 #33).
--   * pending_plan_id / pending_effective_at: the plan to move to and WHEN (copied from current_period_end when
--     scheduled, so a later period roll cannot move it). The worker applies it once pending_effective_at passes.
--   * due_downgrades(): ids-only discovery for wb_worker (same pattern as the lifecycle scan); every write is a tenant tx.
ALTER TABLE billing.subscriptions
  ADD COLUMN pending_plan_id uuid REFERENCES billing.plans (id),
  ADD COLUMN pending_effective_at timestamptz,
  ADD CONSTRAINT subscriptions_pending_ck CHECK ((pending_plan_id IS NULL) = (pending_effective_at IS NULL));

GRANT UPDATE (pending_plan_id, pending_effective_at) ON billing.subscriptions TO wb_app;
GRANT SELECT ON billing.subscriptions, billing.plans, billing.plan_features, billing.entitlement_grants TO wb_worker;
GRANT UPDATE (plan_id, pending_plan_id, pending_effective_at) ON billing.subscriptions TO wb_worker;

-- The due scan's access path: only rows with a pending change are indexed.
CREATE INDEX subscriptions_pending_idx ON billing.subscriptions (pending_effective_at) WHERE pending_plan_id IS NOT NULL;

CREATE POLICY downgrade_scan ON billing.subscriptions FOR SELECT TO wb_migrator
  USING (current_setting('billing.downgrade_scan', true) = 'on');

CREATE FUNCTION billing.due_downgrades(p_now timestamptz, p_limit integer)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing, pg_temp AS $$
BEGIN
  IF p_now IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RETURN;
  END IF;
  PERFORM set_config('billing.downgrade_scan', 'on', true);
  RETURN QUERY
    SELECT s.tenant_id FROM billing.subscriptions s
     WHERE s.pending_plan_id IS NOT NULL AND s.pending_effective_at <= p_now
     ORDER BY s.pending_effective_at LIMIT p_limit;
  PERFORM set_config('billing.downgrade_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION billing.due_downgrades(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.due_downgrades(timestamptz, integer) TO wb_worker;
