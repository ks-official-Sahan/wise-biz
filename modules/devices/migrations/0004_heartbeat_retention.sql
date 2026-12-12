-- Heartbeat retention: 90 days (P1-01a follow-up). The worker prunes across businesses through a SECURITY DEFINER
-- function (ADR 0033 pattern): policies TO wb_migrator gated by a tx-local flag the function sets and clears, and by
-- the age itself, so not even the function can delete a heartbeat younger than 90 days. wb_worker gets EXECUTE only,
-- never DELETE on the table. The function returns a count, never rows. Index: device_heartbeats_at_idx.
CREATE POLICY retention_read ON devices.device_heartbeats FOR SELECT TO wb_migrator
  USING (current_setting('devices.heartbeat_prune', true) = 'on' AND at < now() - interval '90 days');
CREATE POLICY retention_prune ON devices.device_heartbeats FOR DELETE TO wb_migrator
  USING (current_setting('devices.heartbeat_prune', true) = 'on' AND at < now() - interval '90 days');

-- Deletes up to p_limit heartbeats older than 90 days, oldest first; returns how many. Call until it returns < p_limit.
CREATE FUNCTION devices.prune_heartbeats(p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, devices, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50000 THEN
    RETURN 0;
  END IF;
  PERFORM set_config('devices.heartbeat_prune', 'on', true);
  DELETE FROM devices.device_heartbeats WHERE ctid = ANY (ARRAY(
    SELECT ctid FROM devices.device_heartbeats WHERE at < now() - interval '90 days' ORDER BY at LIMIT p_limit));
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('devices.heartbeat_prune', '', true);
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION devices.prune_heartbeats(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION devices.prune_heartbeats(integer) TO wb_worker;
