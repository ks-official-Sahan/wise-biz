-- sales 0006: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
-- find_sale.
GRANT USAGE ON SCHEMA sales TO wb_store_mcp;
GRANT SELECT ON sales.sales, sales.sale_lines, sales.sale_tenders, sales.returns, sales.return_lines, sales.voids
  TO wb_store_mcp;
