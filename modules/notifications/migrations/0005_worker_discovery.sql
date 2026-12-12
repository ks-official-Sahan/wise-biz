-- notifications: delivery discovery without cross-tenant row reads (ADR 0033).
--
-- 0004 gave wb_worker a SELECT policy on every pending row, so a bare worker query (no app.tenant_id) could read any
-- business's notification titles and bodies while they waited for delivery. It is replaced by an ids-only SECURITY
-- DEFINER function: a policy TO wb_migrator gated by a tx-local flag the function sets and clears. The claim, the
-- sends' marks and every other write still run in a tenant tx (tenant_isolation).
DROP POLICY delivery_scan ON notifications.notifications;

CREATE POLICY worker_scan ON notifications.notifications FOR SELECT TO wb_migrator
  USING (current_setting('notifications.worker_scan', true) = 'on' AND (email_pending OR push_pending));

-- Businesses with unleased due rows, the one waiting longest first (UUIDv7: the smallest id is the oldest row), at
-- most 50. p_email / p_push say which channels this worker can send. Index: notifications_delivery_idx.
CREATE FUNCTION notifications.tenants_with_due_deliveries(p_email boolean, p_push boolean)
  RETURNS SETOF uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, notifications, pg_temp AS $$
BEGIN
  IF p_email IS NULL OR p_push IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('notifications.worker_scan', 'on', true);
  RETURN QUERY
    SELECT n.tenant_id FROM notifications.notifications n
     WHERE ((n.email_pending AND p_email) OR (n.push_pending AND p_push))
       AND (n.delivery_lease_until IS NULL OR n.delivery_lease_until < now())
     GROUP BY n.tenant_id ORDER BY min(n.id::text) LIMIT 50;
  PERFORM set_config('notifications.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION notifications.tenants_with_due_deliveries(boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notifications.tenants_with_due_deliveries(boolean, boolean) TO wb_worker;
