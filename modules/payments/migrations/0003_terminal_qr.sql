-- payments: QR tender at the POS terminal (P2-08b-3).
--
-- Decisions:
--   * A terminal opens a QR intent with its own UUIDv7 (the POS needs the id before the network answers, to retry
--     safely). terminal_id records which device owns it: only that device may poll or cancel it (else 404).
--   * The sale that the shopper paid for is recorded on the intent when the sale syncs (sale_id, a claim). A claim is
--     a guarded UPDATE: same terminal, succeeded, the full amount and currency, nothing refunded, unclaimed or the same
--     sale. Voiding or returning that sale queues a gateway refund in the same transaction (sale_voided,
--     sale_returned).
--   * A capture no sale claimed within the offline window (72 h, offline-sync.md) becomes an `unclaimed_capture`
--     reconciliation issue. Nothing refunds it automatically: the shopper may have left with the goods.
--   * The worker discovers tenants through payments.tenants_with_unclaimed (SECURITY DEFINER, tenant ids only, bounded
--     window, partial index), the same shape as tenants_to_settle. It reads the rows in a tenant tx (RLS).
--   * wb_app may set sale_id only (column grant); terminal_id is written at insert (table-level INSERT, 0001).
ALTER TABLE payments.intents ADD COLUMN terminal_id uuid;
ALTER TABLE payments.intents ADD COLUMN sale_id uuid;

-- Void / return: the captures of one sale.
CREATE INDEX intents_sale_idx ON payments.intents (tenant_id, sale_id) WHERE sale_id IS NOT NULL;
-- Cross-tenant discovery of terminal captures no sale claimed.
CREATE INDEX intents_unclaimed_idx ON payments.intents (captured_at)
  WHERE state = 'succeeded' AND terminal_id IS NOT NULL AND sale_id IS NULL;

ALTER TABLE payments.refunds DROP CONSTRAINT refunds_reason_check;
ALTER TABLE payments.refunds ADD CONSTRAINT refunds_reason_check
  CHECK (reason IN ('manual', 'late_capture', 'mismatch', 'order_closed', 'sale_voided', 'sale_returned'));

ALTER TABLE payments.recon_issues DROP CONSTRAINT recon_issues_kind_check;
ALTER TABLE payments.recon_issues ADD CONSTRAINT recon_issues_kind_check
  CHECK (kind IN ('missing_capture', 'missing_refund', 'unexpected_capture', 'unexpected_refund', 'amount_mismatch',
    'refund_state_mismatch', 'unclaimed_capture'));

GRANT UPDATE (sale_id) ON payments.intents TO wb_app;

-- Owner-only read path, gated by a tx-local flag the function sets and clears (as settle_scan, 0002).
CREATE POLICY unclaimed_scan ON payments.intents FOR SELECT TO wb_migrator
  USING (current_setting('payments.unclaimed_scan', true) = 'on' AND state = 'succeeded' AND terminal_id IS NOT NULL
    AND sale_id IS NULL);

-- Index: intents_unclaimed_idx (partial). The range is capped at two days.
CREATE FUNCTION payments.tenants_with_unclaimed(p_from timestamptz, p_to timestamptz) RETURNS SETOF uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments, pg_temp AS $$
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '2 days' THEN
    RETURN;
  END IF;
  PERFORM set_config('payments.unclaimed_scan', 'on', true);
  RETURN QUERY
    SELECT DISTINCT i.tenant_id FROM payments.intents i
     WHERE i.state = 'succeeded' AND i.terminal_id IS NOT NULL AND i.sale_id IS NULL
       AND i.captured_at >= p_from AND i.captured_at < p_to;
  PERFORM set_config('payments.unclaimed_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION payments.tenants_with_unclaimed(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.tenants_with_unclaimed(timestamptz, timestamptz) TO wb_worker;
