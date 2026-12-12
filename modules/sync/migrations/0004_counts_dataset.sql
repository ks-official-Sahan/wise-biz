-- Adds the "counts" dataset (open stock counts a till may scan into, scoped by location). Widens the CHECK only.
ALTER TABLE sync.sync_changes DROP CONSTRAINT sync_changes_dataset_check;
ALTER TABLE sync.sync_changes ADD CONSTRAINT sync_changes_dataset_check CHECK (dataset IN ('catalog', 'prices', 'tax',
  'promotions', 'stock_branch', 'customers_recent', 'policy_snapshot', 'entitlements', 'theme', 'receipt_template',
  'loyalty', 'counts'));
