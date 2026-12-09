-- P2-06a: background sweeps (wb_worker) release expired document holds, e.g. unpaid orders past their deadline.
-- Tenant-scoped writes only (tenant_isolation RLS applies); just the columns a release changes.
GRANT SELECT ON inventory.reservations TO wb_worker;
GRANT UPDATE (status, updated_at) ON inventory.reservations TO wb_worker;
-- A release lowers the reserved count on the held balance rows (qty is never touched: no stock moves).
GRANT UPDATE (reserved, version, updated_at) ON inventory.stock_balances TO wb_worker;
