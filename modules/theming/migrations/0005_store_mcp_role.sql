-- theming 0005: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
-- publish_theme.
GRANT USAGE ON SCHEMA theming TO wb_store_mcp;
GRANT SELECT ON theming.themes TO wb_store_mcp;
GRANT UPDATE (status, version, published_at) ON theming.themes TO wb_store_mcp;
