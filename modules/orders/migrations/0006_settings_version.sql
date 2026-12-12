-- Optimistic concurrency for PUT /settings (If-Match). 0 is reserved for "never saved" (the defaults),
-- so the first saved row starts at 1.
ALTER TABLE orders.settings ADD COLUMN version integer NOT NULL DEFAULT 1;
GRANT UPDATE (version) ON orders.settings TO wb_app;
