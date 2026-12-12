-- customers: campaign discovery without cross-tenant row reads (ADR 0033).
--
-- 0004 gave wb_worker `USING (true)` SELECT on customers.campaigns, so a bare worker query (no app.tenant_id) could read
-- every business's campaign subjects and bodies. It is replaced by an ids-only SECURITY DEFINER function: a policy TO
-- wb_migrator gated by a tx-local flag the function sets and clears. The send job reads the campaign itself in a tenant
-- tx (tenant_isolation), as before.
DROP POLICY worker_jobs_read ON customers.campaigns;

CREATE POLICY worker_scan ON customers.campaigns FOR SELECT TO wb_migrator
  USING (current_setting('customers.worker_scan', true) = 'on' AND status IN ('queued', 'sending'));

-- Queued or sending campaigns, oldest first, at most p_limit (1..1000). Index: campaigns_open_idx.
CREATE FUNCTION customers.open_campaigns(p_limit integer)
  RETURNS TABLE (tenant_id uuid, id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, customers, pg_temp AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RETURN;
  END IF;
  PERFORM set_config('customers.worker_scan', 'on', true);
  RETURN QUERY
    SELECT c.tenant_id, c.id FROM customers.campaigns c
     WHERE c.status IN ('queued', 'sending')
     ORDER BY c.created_at, c.id LIMIT p_limit;
  PERFORM set_config('customers.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION customers.open_campaigns(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customers.open_campaigns(integer) TO wb_worker;
