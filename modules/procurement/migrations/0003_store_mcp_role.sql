-- procurement 0003: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.
-- draft_po. Writing a draft's lines deletes and re-inserts them.
GRANT USAGE ON SCHEMA procurement TO wb_store_mcp;
GRANT SELECT ON procurement.suppliers TO wb_store_mcp;
GRANT SELECT, INSERT ON procurement.po_sequences, procurement.purchase_orders TO wb_store_mcp;
GRANT UPDATE (last_no) ON procurement.po_sequences TO wb_store_mcp;
GRANT SELECT, INSERT, DELETE ON procurement.po_lines TO wb_store_mcp;
