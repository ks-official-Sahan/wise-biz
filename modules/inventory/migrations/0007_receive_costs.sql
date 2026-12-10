-- Latest receipt cost per (location, variant): a projection of receive movements from goods receipts (P1-14).
-- Stock valuation reads this instead of probing the partitioned ledger once per balance row.
--   * Written only by receiveStock, in the same transaction as the receipt and its movements.
--   * One row per (tenant, location, variant). The newest receipt wins by (received_at, receipt_id); an older
--     backdated receipt never overwrites a newer cost.
--   * Lines without a cost are not projected (NULL cost means unknown, never 0).
--   * The ledger stays the source of truth: the backfill below rebuilds the same rows from it.

CREATE TABLE inventory.receive_costs (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  received_at timestamptz NOT NULL,
  receipt_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, variant_id)
);

-- Fallback when a location never received the variant: the newest cost anywhere in the tenant.
CREATE INDEX receive_costs_tenant_variant_idx
  ON inventory.receive_costs (tenant_id, variant_id, received_at DESC, receipt_id DESC);

ALTER TABLE inventory.receive_costs ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory.receive_costs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inventory.receive_costs USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Upsert only: rows are replaced in place, never deleted.
REVOKE UPDATE, DELETE, TRUNCATE ON inventory.receive_costs FROM wb_app;
GRANT SELECT, INSERT ON inventory.receive_costs TO wb_app;
GRANT UPDATE (unit_cost_minor, currency, received_at, receipt_id, updated_at) ON inventory.receive_costs TO wb_app;

-- Backfill from the ledger. The migrator is NOBYPASSRLS and FORCE RLS hides every tenant from it, so a transient
-- SELECT-only policy on inventory.receipts lists the tenants that ever received stock (tenant ids only; same pattern
-- as tenancy 0013). It is dropped in this transaction. Writes run one tenant at a time with app.tenant_id set, so
-- tenant_isolation still applies to the ledger read and the insert. Index use: stock_movements_tenant_receive_idx.
CREATE POLICY backfill_tenant_ids ON inventory.receipts FOR SELECT TO wb_migrator USING (true);

DO $$
DECLARE
  ids uuid[];
  tid uuid;
BEGIN
  -- Collect the ids first: changing app.tenant_id must not happen under a live cursor.
  SELECT coalesce(array_agg(DISTINCT tenant_id), '{}') INTO ids FROM inventory.receipts;
  FOREACH tid IN ARRAY ids LOOP
    PERFORM set_config('app.tenant_id', tid::text, true);
    INSERT INTO inventory.receive_costs (tenant_id, location_id, variant_id, unit_cost_minor, currency, received_at,
      receipt_id)
    SELECT DISTINCT ON (m.location_id, m.variant_id)
           m.tenant_id, m.location_id, m.variant_id, m.unit_cost_minor, r.currency, m.occurred_at, r.id
      FROM inventory.stock_movements m
      JOIN inventory.receipts r ON r.tenant_id = m.tenant_id AND r.id = m.source_id
     WHERE m.tenant_id = tid AND m.reason = 'receive' AND m.source_type = 'receipt' AND m.unit_cost_minor IS NOT NULL
     ORDER BY m.location_id, m.variant_id, m.occurred_at DESC, m.id DESC;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;

DROP POLICY backfill_tenant_ids ON inventory.receipts;
