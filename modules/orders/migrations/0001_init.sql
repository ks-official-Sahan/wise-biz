-- orders: quotes, orders, payments and layaway schedules (P2-06a).
--   * Money is bigint minor units with an ISO 4217 code; quantities numeric(18,4) (the inventory scale).
--   * Ids are UUIDv7 from the server. tenant_id leads every key and index; RLS is forced on every table.
--   * Stock is NOT written here: reserve, release and commit go through the inventory port (AGENTS.md rule 6).
--   * No PII: a customer is a bare customer_id, a delivery address a bare address id (both customers-module refs).
CREATE SCHEMA orders AUTHORIZATION wb_migrator;
GRANT USAGE ON SCHEMA orders TO wb_app, wb_worker;

-- One row per business; a missing row means these defaults.
CREATE TABLE orders.settings (
  tenant_id uuid PRIMARY KEY,
  quote_valid_days integer NOT NULL DEFAULT 14 CHECK (quote_valid_days BETWEEN 1 AND 365),
  reservation_ttl_minutes integer NOT NULL DEFAULT 60 CHECK (reservation_ttl_minutes BETWEEN 1 AND 10080),
  layaway_min_deposit_bps integer NOT NULL DEFAULT 2000 CHECK (layaway_min_deposit_bps BETWEEN 0 AND 10000),
  layaway_cancel_fee_bps integer NOT NULL DEFAULT 1000 CHECK (layaway_cancel_fee_bps BETWEEN 0 AND 10000),
  layaway_max_days integer NOT NULL DEFAULT 90 CHECK (layaway_max_days BETWEEN 1 AND 365),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Gapless per-tenant numbers: UPDATE ... RETURNING under the row lock, rolled back with the transaction that took it.
CREATE TABLE orders.counters (
  tenant_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('quote', 'order')),
  last_no bigint NOT NULL CHECK (last_no >= 0),
  CONSTRAINT counters_pkey PRIMARY KEY (tenant_id, kind)
);

CREATE TABLE orders.quotes (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  quote_no bigint NOT NULL CHECK (quote_no >= 1),
  branch_id uuid NOT NULL,
  location_id uuid NOT NULL,
  customer_id uuid,
  price_list_id uuid NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL CHECK (status IN ('draft', 'sent', 'accepted', 'expired', 'cancelled', 'converted')),
  valid_until date NOT NULL,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor bigint NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  converted_order_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quotes_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT quotes_no_uq UNIQUE (tenant_id, quote_no)
);
-- Keyset list filtered by status (newest first walks id backwards). Unfiltered lists use the primary key.
CREATE INDEX quotes_status_idx ON orders.quotes (tenant_id, status, id);
-- The expiry sweep looks across tenants for open quotes past their date: partial, so it stays tiny.
CREATE INDEX quotes_expiry_idx ON orders.quotes (valid_until) WHERE status IN ('draft', 'sent', 'accepted');

-- Prices are frozen here at quote time and copied to the order on convert.
CREATE TABLE orders.quote_lines (
  tenant_id uuid NOT NULL,
  quote_id uuid NOT NULL,
  line integer NOT NULL CHECK (line >= 1),
  variant_id uuid NOT NULL,
  qty numeric(18,4) NOT NULL CHECK (qty > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  discount_minor bigint NOT NULL CHECK (discount_minor >= 0),
  tax_minor bigint NOT NULL CHECK (tax_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  CONSTRAINT quote_lines_pkey PRIMARY KEY (tenant_id, quote_id, line),
  CONSTRAINT quote_lines_quote_fk FOREIGN KEY (tenant_id, quote_id) REFERENCES orders.quotes (tenant_id, id)
);

CREATE TABLE orders.orders (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  order_no bigint NOT NULL CHECK (order_no >= 1),
  channel text NOT NULL CHECK (channel IN ('counter', 'phone', 'storefront')),
  kind text NOT NULL CHECK (kind IN ('standard', 'layaway')),
  fulfilment text NOT NULL CHECK (fulfilment IN ('pickup', 'delivery')),
  status text NOT NULL CHECK (status IN ('pending', 'confirmed', 'picking', 'packed', 'ready', 'completed', 'cancelled')),
  outcome text CHECK (outcome IN ('picked_up', 'delivered')),
  branch_id uuid NOT NULL,
  location_id uuid NOT NULL,
  customer_id uuid,
  delivery_address_id uuid,
  quote_id uuid,
  price_list_id uuid NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  -- Projection of the insert-only payments table, updated in the same transaction as each payment.
  paid_minor bigint NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
  CONSTRAINT orders_not_overpaid CHECK (paid_minor <= total_minor),
  -- Unpaid storefront holds only: the sweep releases the stock when this passes while nothing is paid.
  hold_expires_at timestamptz,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  CONSTRAINT orders_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT orders_no_uq UNIQUE (tenant_id, order_no),
  CONSTRAINT orders_delivery_chk CHECK (fulfilment = 'pickup' OR delivery_address_id IS NOT NULL)
);
-- Keyset lists (newest first = id descending): unfiltered uses the primary key, these serve the two filters.
CREATE INDEX orders_status_idx ON orders.orders (tenant_id, status, id);
CREATE INDEX orders_channel_idx ON orders.orders (tenant_id, channel, id);
-- The expiry sweep: unpaid confirmed holds that carry a deadline, across tenants.
-- A quote converts to at most one order.
CREATE UNIQUE INDEX orders_quote_uq ON orders.orders (tenant_id, quote_id) WHERE quote_id IS NOT NULL;
CREATE INDEX orders_hold_idx ON orders.orders (hold_expires_at)
  WHERE status = 'confirmed' AND hold_expires_at IS NOT NULL;

CREATE TABLE orders.order_lines (
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL,
  line integer NOT NULL CHECK (line >= 1),
  variant_id uuid NOT NULL,
  qty numeric(18,4) NOT NULL CHECK (qty > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  discount_minor bigint NOT NULL CHECK (discount_minor >= 0),
  tax_minor bigint NOT NULL CHECK (tax_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  CONSTRAINT order_lines_pkey PRIMARY KEY (tenant_id, order_id, line),
  CONSTRAINT order_lines_order_fk FOREIGN KEY (tenant_id, order_id) REFERENCES orders.orders (tenant_id, id)
);

-- Insert-only money trail. A refund is a negative row; orders.paid_minor is the running sum.
CREATE TABLE orders.payments (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('deposit', 'installment', 'balance', 'refund')),
  amount_minor bigint NOT NULL CHECK ((kind = 'refund' AND amount_minor < 0) OR (kind <> 'refund' AND amount_minor > 0)),
  method text NOT NULL CHECK (method IN ('cash', 'card', 'transfer', 'other')),
  -- An opaque external reference (receipt no, transfer id). Never card data.
  reference text NOT NULL DEFAULT '' CHECK (length(reference) <= 80),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL,
  CONSTRAINT payments_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT payments_order_fk FOREIGN KEY (tenant_id, order_id) REFERENCES orders.orders (tenant_id, id)
);
CREATE INDEX payments_order_idx ON orders.payments (tenant_id, order_id, id);

CREATE TABLE orders.schedule (
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  due_on date NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  CONSTRAINT schedule_pkey PRIMARY KEY (tenant_id, order_id, seq),
  CONSTRAINT schedule_order_fk FOREIGN KEY (tenant_id, order_id) REFERENCES orders.orders (tenant_id, id)
);

ALTER TABLE "orders"."settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "orders"."settings" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "orders"."counters" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."counters" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "orders"."counters" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "orders"."quotes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."quotes" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "orders"."quotes" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "orders"."quote_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."quote_lines" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "orders"."quote_lines" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "orders"."orders" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."orders" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "orders"."orders" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "orders"."order_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."order_lines" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "orders"."order_lines" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "orders"."payments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."payments" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "orders"."payments" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "orders"."schedule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."schedule" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "orders"."schedule" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Least privilege: only the columns that change are updatable; payments, order lines and the schedule are append-only.
REVOKE UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA orders FROM wb_app;
GRANT UPDATE (quote_valid_days, reservation_ttl_minutes, layaway_min_deposit_bps, layaway_cancel_fee_bps, layaway_max_days, updated_at)
  ON orders.settings TO wb_app;
GRANT UPDATE (last_no) ON orders.counters TO wb_app;
GRANT UPDATE (status, valid_until, notes, discount_minor, tax_minor, total_minor, converted_order_id, version, updated_at)
  ON orders.quotes TO wb_app;
GRANT DELETE ON orders.quote_lines TO wb_app; -- a quote's lines are replaced on edit
GRANT UPDATE (status, outcome, paid_minor, hold_expires_at, version, updated_at, confirmed_at, completed_at, cancelled_at)
  ON orders.orders TO wb_app;

-- The expiry sweep (wb_worker) finds work across tenants with SELECT only; its writes run tenant-scoped (RLS) and
-- touch only the columns a hold expiry or quote expiry changes. It never cancels a paid order, so no payment grant.
CREATE POLICY worker_sweep_read ON orders.orders FOR SELECT TO wb_worker USING (true);
CREATE POLICY worker_sweep_read ON orders.quotes FOR SELECT TO wb_worker USING (true);
GRANT SELECT ON orders.orders, orders.quotes, orders.settings TO wb_worker;
GRANT UPDATE (status, hold_expires_at, version, updated_at, cancelled_at) ON orders.orders TO wb_worker;
GRANT UPDATE (status, version, updated_at) ON orders.quotes TO wb_worker;
