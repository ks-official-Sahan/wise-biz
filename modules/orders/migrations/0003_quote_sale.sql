-- A quote redeemed at the till (P2-06d): the sale that carried its lines. Written in the same transaction as the
-- status change. wb_app may write only this column, so the grant is column-level like the others on quotes.
ALTER TABLE orders.quotes ADD COLUMN converted_sale_id uuid NULL;
GRANT UPDATE (converted_sale_id) ON orders.quotes TO wb_app;
