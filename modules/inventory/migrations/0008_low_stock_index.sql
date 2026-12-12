-- Home tile: count of items below their minimum per location. Only rows the low-stock evaluator flagged
-- (low_since set) are indexed, so the count reads a few index entries instead of every threshold row.
CREATE INDEX stock_thresholds_low_idx ON inventory.stock_thresholds (tenant_id, location_id)
  WHERE low_since IS NOT NULL;
