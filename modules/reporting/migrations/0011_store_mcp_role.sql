-- reporting 0011: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
GRANT USAGE ON SCHEMA reporting TO wb_store_mcp;
GRANT SELECT ON reporting.rollup_day, reporting.rollup_sku_day, reporting.rollup_operator_day TO wb_store_mcp;
