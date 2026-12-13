-- P2-08e hardening.
--   * wb_worker reads only the intent columns its jobs use: never the QR payload, the hosted-page URL or the card
--     brand, last four and auth code. worker_sweep_read (0001) still limits which rows it sees.
--   * payments.tenants_with_unclaimed accepts up to 30 days, so the hourly job catches up after a long worker outage
--     (it used to cap at 2 days and skip older captures for good).
-- wb_app's table-wide UPDATE from 0001 was already narrowed to columns in 0002; test "wb_app has column UPDATE only"
-- pins it.

REVOKE SELECT ON payments.intents FROM wb_worker;
GRANT SELECT (tenant_id, id, order_id, amount_minor, currency, method, provider, provider_ref, state, captured_minor,
  refunded_minor, failure_code, expires_at, created_by, created_at, updated_at, version, captured_at, settled_minor,
  terminal_id, sale_id) ON payments.intents TO wb_worker;

-- Index: intents_unclaimed_idx (partial). shortcut: rows with an open or resolved issue stay in the index and keep
-- their tenant in the scan for 30 days; fine while unclaimed captures are rare, add an anti-join if they are not.
CREATE OR REPLACE FUNCTION payments.tenants_with_unclaimed(p_from timestamptz, p_to timestamptz) RETURNS SETOF uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments, pg_temp AS $$
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '30 days' THEN
    RETURN;
  END IF;
  PERFORM set_config('payments.unclaimed_scan', 'on', true);
  RETURN QUERY
    SELECT DISTINCT i.tenant_id FROM payments.intents i
     WHERE i.state = 'succeeded' AND i.terminal_id IS NOT NULL AND i.sale_id IS NULL
       AND i.captured_at >= p_from AND i.captured_at < p_to;
  PERFORM set_config('payments.unclaimed_scan', '', true);
END $$;
