-- wb:no-transaction
-- shortlinks: the order page lists its links newest first (keyset order created_at DESC, id DESC).
CREATE INDEX CONCURRENTLY pay_links_order_idx ON shortlinks.pay_links (tenant_id, order_id, created_at DESC, id DESC)
