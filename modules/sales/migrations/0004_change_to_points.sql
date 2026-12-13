-- sales: change the customer kept as loyalty points (P2-08f, ADR 0037).
--
-- Decisions:
--   * Cash in the drawer, outside the payable: payable_minor and the tenders stay what the price list says, and this
--     column says how much of the cash tenders' change stayed in the drawer. Loyalty credits it from the event.
--   * Shift expected cash adds it, and a void in the shift subtracts it (the customer gets it back with the sale).
--   * ADD COLUMN with a constant default is metadata only; the check is added NOT VALID and validated in 0005, so
--     this file's ACCESS EXCLUSIVE lock does not wait on a scan of sales.
ALTER TABLE sales.sales ADD COLUMN change_to_points_minor bigint NOT NULL DEFAULT 0;
ALTER TABLE sales.sales ADD CONSTRAINT sales_change_to_points_check CHECK (change_to_points_minor >= 0) NOT VALID;
