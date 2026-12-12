-- orders: worker discovery without cross-tenant row reads.
--
-- 0001/0002 gave wb_worker `USING (true)` SELECT policies on orders, quotes and customer_messages, so a bare worker
-- query (no app.tenant_id) could read every tenant's notes, customer ids and message bodies. They are replaced by
-- ids-only SECURITY DEFINER functions (the payments.tenants_to_settle pattern, payments 0002): a policy TO wb_migrator
-- gated by a tx-local flag the function sets and clears. All worker writes still run in a tenant tx (tenant_isolation).
DROP POLICY worker_sweep_read ON orders.orders;
DROP POLICY worker_sweep_read ON orders.quotes;
DROP POLICY worker_jobs_read ON orders.customer_messages;

CREATE POLICY worker_scan ON orders.orders FOR SELECT TO wb_migrator
  USING (current_setting('orders.worker_scan', true) = 'on' AND status = 'confirmed' AND hold_expires_at IS NOT NULL);
CREATE POLICY worker_scan ON orders.quotes FOR SELECT TO wb_migrator
  USING (current_setting('orders.worker_scan', true) = 'on' AND status IN ('draft', 'sent', 'accepted'));
CREATE POLICY worker_scan ON orders.customer_messages FOR SELECT TO wb_migrator
  USING (current_setting('orders.worker_scan', true) = 'on' AND status IN ('pending', 'sending'));

-- Confirmed holds past their deadline (the sweep re-checks paid_minor under lock). Index: orders_hold_idx.
CREATE FUNCTION orders.due_holds(p_now timestamptz, p_limit integer, p_skip uuid[])
  RETURNS TABLE (tenant_id uuid, id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, orders, pg_temp AS $$
BEGIN
  IF p_now IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 OR coalesce(cardinality(p_skip), 0) > 10000 THEN
    RETURN;
  END IF;
  PERFORM set_config('orders.worker_scan', 'on', true);
  RETURN QUERY
    SELECT o.tenant_id, o.id FROM orders.orders o
     WHERE o.status = 'confirmed' AND o.hold_expires_at IS NOT NULL AND o.hold_expires_at < p_now
       AND NOT (o.id = ANY (coalesce(p_skip, '{}')))
     ORDER BY o.hold_expires_at LIMIT p_limit;
  PERFORM set_config('orders.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION orders.due_holds(timestamptz, integer, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orders.due_holds(timestamptz, integer, uuid[]) TO wb_worker;

-- One row per expired open quote (tenant id only), oldest first. Index: quotes_expiry_idx.
CREATE FUNCTION orders.expired_quote_tenants(p_today date, p_limit integer, p_skip uuid[])
  RETURNS SETOF uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, orders, pg_temp AS $$
BEGIN
  IF p_today IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 OR coalesce(cardinality(p_skip), 0) > 10000 THEN
    RETURN;
  END IF;
  PERFORM set_config('orders.worker_scan', 'on', true);
  RETURN QUERY
    SELECT q.tenant_id FROM orders.quotes q
     WHERE q.status IN ('draft', 'sent', 'accepted') AND q.valid_until < p_today
       AND NOT (q.tenant_id = ANY (coalesce(p_skip, '{}')))
     ORDER BY q.valid_until LIMIT p_limit;
  PERFORM set_config('orders.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION orders.expired_quote_tenants(date, integer, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orders.expired_quote_tenants(date, integer, uuid[]) TO wb_worker;

-- Tenants with queued or in-flight customer messages. Index: customer_messages_open_idx.
CREATE FUNCTION orders.tenants_with_open_messages()
  RETURNS SETOF uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, orders, pg_temp AS $$
BEGIN
  PERFORM set_config('orders.worker_scan', 'on', true);
  RETURN QUERY
    SELECT DISTINCT m.tenant_id FROM orders.customer_messages m WHERE m.status IN ('pending', 'sending');
  PERFORM set_config('orders.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION orders.tenants_with_open_messages() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orders.tenants_with_open_messages() TO wb_worker;
