-- pricing 0004: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.

-- CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

GRANT USAGE ON SCHEMA pricing TO wb_store_mcp;
GRANT SELECT ON pricing.price_lists, pricing.prices, pricing.promotions TO wb_store_mcp;
-- adjust_price locks the list, upserts or removes prices and bumps the list version.
GRANT UPDATE (version, updated_at) ON pricing.price_lists TO wb_store_mcp;
GRANT INSERT, DELETE ON pricing.prices TO wb_store_mcp;
GRANT UPDATE (price_minor, updated_at) ON pricing.prices TO wb_store_mcp;
-- create_promotion (draft) and pause_promotion.
GRANT INSERT ON pricing.promotions TO wb_store_mcp;
GRANT UPDATE (status, published_at, version, updated_at) ON pricing.promotions TO wb_store_mcp;
-- create_promotion inserts a draft; pause_promotion archives.
CREATE POLICY store_mcp_draft_promotion ON pricing.promotions AS RESTRICTIVE FOR INSERT TO wb_store_mcp
  WITH CHECK (status = 'draft');
CREATE POLICY store_mcp_archive_promotion ON pricing.promotions AS RESTRICTIVE FOR UPDATE TO wb_store_mcp
  WITH CHECK (status = 'archived');
