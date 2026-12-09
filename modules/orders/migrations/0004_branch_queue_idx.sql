-- The till's order queue (GET /v1/orders/terminal/queue): open orders of one branch, oldest first.
-- Partial on the open statuses, so the LIMIT stops early and closed history never enters the index.
CREATE INDEX orders_branch_queue_idx ON orders.orders (tenant_id, branch_id, id)
  WHERE status IN ('confirmed', 'picking', 'packed', 'ready');
