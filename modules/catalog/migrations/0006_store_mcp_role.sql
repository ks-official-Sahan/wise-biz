-- catalog 0006: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
-- Variant display names in previews.
GRANT USAGE ON SCHEMA catalog TO wb_store_mcp;
GRANT SELECT (tenant_id, id, name) ON catalog.variants TO wb_store_mcp;
