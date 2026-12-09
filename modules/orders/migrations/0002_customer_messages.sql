-- Customer emails for quote and order status changes (P2-06b). A row is written in the SAME transaction as the status
-- change, so a rolled-back change never mails anyone. Subject and body are composed at that moment from business-level
-- facts only (business and branch names, the reference, the total): no customer name, address or email is stored here.
-- The address is looked up and decrypted by the send job just before the send and never persisted.
-- The send job (wb_worker) claims rows with FOR UPDATE SKIP LOCKED and marks them 'sending' BEFORE the send, so delivery
-- is at most once: a crash leaves 'sending', which a later run marks 'failed' and never resends.
CREATE TABLE orders.customer_messages (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('quote_sent', 'order_confirmed', 'order_ready', 'order_completed', 'order_cancelled')),
  order_id uuid,
  quote_id uuid,
  customer_id uuid NOT NULL,
  subject text NOT NULL CHECK (length(subject) <= 300),
  body text NOT NULL CHECK (length(body) <= 4000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  claimed_at timestamptz,
  sent_at timestamptz,
  CONSTRAINT customer_messages_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT customer_messages_subject_ck CHECK ((order_id IS NULL) <> (quote_id IS NULL)),
  CONSTRAINT customer_messages_order_fk FOREIGN KEY (tenant_id, order_id) REFERENCES orders.orders (tenant_id, id),
  CONSTRAINT customer_messages_quote_fk FOREIGN KEY (tenant_id, quote_id) REFERENCES orders.quotes (tenant_id, id)
);
-- The job's scan: open rows oldest first, across tenants. Partial, so sent history does not bloat it.
CREATE INDEX customer_messages_open_idx ON orders.customer_messages (created_at, tenant_id, id)
  WHERE status IN ('pending', 'sending');
-- History per order or quote (console timeline) and the FK checks.
CREATE INDEX customer_messages_order_idx ON orders.customer_messages (tenant_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX customer_messages_quote_idx ON orders.customer_messages (tenant_id, quote_id) WHERE quote_id IS NOT NULL;

ALTER TABLE orders.customer_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders.customer_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders.customer_messages
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- wb_app only enqueues and reads history; it never edits a message.
REVOKE UPDATE, DELETE, TRUNCATE ON orders.customer_messages FROM wb_app;
-- wb_worker enqueues too (the expiry sweep cancels orders), finds open rows across tenants, and moves only the status.
CREATE POLICY worker_jobs_read ON orders.customer_messages FOR SELECT TO wb_worker USING (true);
GRANT SELECT, INSERT ON orders.customer_messages TO wb_worker;
GRANT UPDATE (status, attempts, claimed_at, sent_at) ON orders.customer_messages TO wb_worker;
