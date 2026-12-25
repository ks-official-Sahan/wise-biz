-- procurement 0003: grants for wb_store_mcp, the Store MCP server's role (ADR 0052). The role must exist before this runs.

-- CREATE POLICY takes ACCESS EXCLUSIVE: give up and rerun rather than queue behind a long reader.
SET LOCAL lock_timeout = '5s';

-- draft_po. Writing a draft's lines deletes and re-inserts them.
GRANT USAGE ON SCHEMA procurement TO wb_store_mcp;
GRANT SELECT ON procurement.suppliers TO wb_store_mcp;
GRANT SELECT, INSERT ON procurement.po_sequences, procurement.purchase_orders TO wb_store_mcp;
GRANT UPDATE (last_no) ON procurement.po_sequences TO wb_store_mcp;
GRANT SELECT, INSERT, DELETE ON procurement.po_lines TO wb_store_mcp;
-- A draft order only, and lines only under a draft order.
CREATE POLICY store_mcp_draft_po ON procurement.purchase_orders AS RESTRICTIVE FOR INSERT TO wb_store_mcp
  WITH CHECK (status = 'draft');
CREATE POLICY store_mcp_draft_lines_insert ON procurement.po_lines AS RESTRICTIVE FOR INSERT TO wb_store_mcp
  WITH CHECK (EXISTS (
    SELECT 1 FROM procurement.purchase_orders p
    WHERE p.tenant_id = po_lines.tenant_id AND p.id = po_lines.purchase_order_id AND p.status = 'draft'));
CREATE POLICY store_mcp_draft_lines_delete ON procurement.po_lines AS RESTRICTIVE FOR DELETE TO wb_store_mcp
  USING (EXISTS (
    SELECT 1 FROM procurement.purchase_orders p
    WHERE p.tenant_id = po_lines.tenant_id AND p.id = po_lines.purchase_order_id AND p.status = 'draft'));
