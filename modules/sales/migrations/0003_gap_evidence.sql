-- sales: reads behind inventory gap-case evidence (P2-04b). Each serves one evidence source, bounded by the case
-- window, so a case page never scans a tenant's whole sales history.
--
-- Decisions:
--   * Voids and no-receipt returns are found by time first, then joined to their lines for location and variant.
--   * Price-override lines are rare; a partial index keeps them apart from list-price lines.
--   * A shift overlaps the window when it opened before the window ends and is still open or closed after it starts;
--     the expression index serves the second half (open shifts sort as closing at infinity).
CREATE INDEX voids_tenant_occurred_idx ON sales.voids (tenant_id, occurred_at DESC);
CREATE INDEX returns_tenant_no_receipt_idx ON sales.returns (tenant_id, occurred_at DESC) WHERE sale_id IS NULL;
CREATE INDEX sale_lines_tenant_override_idx ON sales.sale_lines (tenant_id, variant_id, location_id)
  WHERE price_source = 'override';
CREATE INDEX shifts_tenant_branch_closing_idx
  ON sales.shifts (tenant_id, branch_id, (coalesce(closed_at, 'infinity'::timestamptz)));
