-- inventory 0009: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
GRANT USAGE ON SCHEMA inventory TO wb_store_mcp;
-- Stock reads.
GRANT SELECT (tenant_id, variant_id, tracks_batches, archived) ON inventory.variant_facts TO wb_store_mcp;
GRANT SELECT (tenant_id, location_id, low_since) ON inventory.stock_thresholds TO wb_store_mcp;
GRANT SELECT ON inventory.batches, inventory.gap_cases, inventory.gap_tasks TO wb_store_mcp;
-- adjust_stock: the ledger and its balance projection. No UPDATE or DELETE on the ledger.
GRANT SELECT, INSERT ON inventory.stock_movements, inventory.stock_balances TO wb_store_mcp;
GRANT UPDATE (qty, version, updated_at) ON inventory.stock_balances TO wb_store_mcp;
GRANT INSERT ON inventory.adjustments, inventory.adjustment_lines TO wb_store_mcp;
