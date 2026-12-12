-- pricing: FX provider refresh (P2-08c slice 5).
--
-- Decisions:
--   * The worker refreshes only pairs a tenant has recorded at least once (manual first). Forced RLS hides every row
--     from an unscoped worker, so discovery is pricing.fx_pairs(): SECURITY DEFINER, returns (tenant_id, base, quote)
--     only, never a rate. It reads through a SELECT policy for the owner gated by a tx-local flag it sets and clears
--     (same shape as payments.tenants_to_settle, payments 0002). All writes run in a tenant tx (RLS).
--   * A provider row is unique per (tenant, pair, as-of time): a re-run, or two workers at once, inserts nothing.
--   * Least privilege: wb_worker gets SELECT and INSERT on fx_rates only. Rates stay append-only.
--   * SECURITY DEFINER functions resolve pg_catalog first (search_path = pg_catalog, pricing, pg_temp).
CREATE UNIQUE INDEX fx_rates_provider_key ON pricing.fx_rates (tenant_id, base, quote, valid_from)
  WHERE source = 'provider';

CREATE POLICY fx_scan ON pricing.fx_rates FOR SELECT TO wb_migrator
  USING (current_setting('pricing.fx_scan', true) = 'on');

-- shortcut: scans the pair index across all tenants; move to a pairs table when tenants x pairs reaches ~1e5.
CREATE FUNCTION pricing.fx_pairs() RETURNS TABLE (tenant_id uuid, base text, quote text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pricing, pg_temp AS $$
BEGIN
  PERFORM set_config('pricing.fx_scan', 'on', true);
  RETURN QUERY SELECT DISTINCT f.tenant_id, f.base::text, f.quote::text FROM pricing.fx_rates f;
  PERFORM set_config('pricing.fx_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION pricing.fx_pairs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pricing.fx_pairs() TO wb_worker;

GRANT SELECT, INSERT ON pricing.fx_rates TO wb_worker;
