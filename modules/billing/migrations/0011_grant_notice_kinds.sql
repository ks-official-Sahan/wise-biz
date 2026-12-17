-- billing 0011: grant notices go out twice (spec #21: 14 and 3 days before the grant ends).
--   * grant_notices.kind: expiring_first | expiring_final | lapsed. A grant gets only the nearest notice that applies.
--   * settings: grant_notice_days (7) is replaced by grant_notice_first_days (14) and grant_notice_final_days (3).
--   * due_grant_notices(): takes both lead times; same ids-only scan, still on entitlement_grants_ends_idx.
-- Both tables are FORCE RLS: lift it for the data fix, then restore (as 0010 does for settings).
ALTER TABLE billing.grant_notices NO FORCE ROW LEVEL SECURITY;
ALTER TABLE billing.grant_notices DROP CONSTRAINT grant_notices_kind_check;
-- The one notice 0010 sent was the early one: the final notice is still due.
UPDATE billing.grant_notices SET kind = 'expiring_first' WHERE kind = 'expiring';
ALTER TABLE billing.grant_notices ADD CONSTRAINT grant_notices_kind_check
  CHECK (kind IN ('expiring_first', 'expiring_final', 'lapsed'));
ALTER TABLE billing.grant_notices FORCE ROW LEVEL SECURITY;

ALTER TABLE billing.settings NO FORCE ROW LEVEL SECURITY;
DELETE FROM billing.settings WHERE key = 'grant_notice_days';
INSERT INTO billing.settings (key, value) VALUES ('grant_notice_first_days', 14), ('grant_notice_final_days', 3);
ALTER TABLE billing.settings FORCE ROW LEVEL SECURITY;

DROP FUNCTION billing.due_grant_notices(timestamptz, integer, integer);
CREATE FUNCTION billing.due_grant_notices(p_now timestamptz, p_first_days integer, p_final_days integer, p_limit integer)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing, pg_temp AS $$
BEGIN
  IF p_now IS NULL OR p_first_days IS NULL OR p_first_days < 0 OR p_final_days IS NULL OR p_final_days < 0
     OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RETURN;
  END IF;
  PERFORM set_config('billing.grant_scan', 'on', true);
  RETURN QUERY
    SELECT DISTINCT g.tenant_id FROM billing.entitlement_grants g
     WHERE g.ends_at IS NOT NULL AND g.ends_at <= p_now + make_interval(days => greatest(p_first_days, p_final_days))
       AND NOT EXISTS (
         SELECT 1 FROM billing.grant_notices n
          WHERE n.tenant_id = g.tenant_id AND n.grant_id = g.id
            AND n.kind = CASE WHEN g.ends_at <= p_now THEN 'lapsed'
                              WHEN g.ends_at <= p_now + make_interval(days => p_final_days) THEN 'expiring_final'
                              ELSE 'expiring_first' END)
     LIMIT p_limit;
  PERFORM set_config('billing.grant_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION billing.due_grant_notices(timestamptz, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.due_grant_notices(timestamptz, integer, integer, integer) TO wb_worker;
