-- Imports a worker crash left queued or running (P1-02c follow-up). The worker finds them through an ids-only
-- SECURITY DEFINER function (ADR 0033, the orders.due_holds pattern), never a cross-tenant read on catalog.imports:
-- a policy TO wb_migrator gated by a tx-local flag the function sets and clears. runImport re-checks status and takes
-- the import's advisory lock, so a run that is still alive is never doubled.
CREATE POLICY worker_scan ON catalog.imports FOR SELECT TO wb_migrator
  USING (current_setting('catalog.worker_scan', true) = 'on' AND status IN ('queued', 'running'));

CREATE INDEX imports_open_idx ON catalog.imports ((coalesce(started_at, created_at)))
  WHERE status IN ('queued', 'running');

-- Open imports untouched since p_before, oldest first. Index: imports_open_idx.
CREATE FUNCTION catalog.stale_imports(p_before timestamptz, p_limit integer)
  RETURNS TABLE (tenant_id uuid, id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, catalog, pg_temp AS $$
BEGIN
  IF p_before IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RETURN;
  END IF;
  PERFORM set_config('catalog.worker_scan', 'on', true);
  RETURN QUERY
    SELECT i.tenant_id, i.id FROM catalog.imports i
     WHERE i.status IN ('queued', 'running') AND coalesce(i.started_at, i.created_at) < p_before
     ORDER BY coalesce(i.started_at, i.created_at) LIMIT p_limit;
  PERFORM set_config('catalog.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION catalog.stale_imports(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.stale_imports(timestamptz, integer) TO wb_worker;
