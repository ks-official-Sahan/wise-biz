-- sales: tenders paid through the payments gateway (P2-08b-3, QR at the terminal).
--
-- Decisions:
--   * A bank-transfer tender may name the payments intent the shopper paid (contract: tender.gateway.intentId). The
--     id is a snapshot for receipts and reports; payments owns the intent and records the claiming sale on its side.
--   * No FK and no index: the intent lives in another module, and nothing in sales looks tenders up by it.
ALTER TABLE sales.sale_tenders ADD COLUMN gateway_intent_id uuid;
ALTER TABLE sales.return_tenders ADD COLUMN gateway_intent_id uuid;
