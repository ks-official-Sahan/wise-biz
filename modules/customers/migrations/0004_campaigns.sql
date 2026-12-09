-- Campaigns v1 (P2-05e, ADR 0029 item 5).
--   * customer_stats: RFM projection of sales.sale.completed, keyed by the alias-resolved customer. Written by the
--     stats consumer (wb_worker) and by merge (wb_app, same transaction: source folds into target).
--   * stat_sales: one row per sale applied, so a replayed sale.completed never counts twice and a void subtracts once.
--   * campaigns: typed segment columns (no jsonb). Sent by a worker job; the job never stores an email address.
--   * campaign_deliveries: UNIQUE (tenant, campaign, customer) is the at-most-once guard; 'pending' is written and
--     committed BEFORE the send, so a crash leaves a row that is never resent.
CREATE TABLE customers.customer_stats (
  tenant_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  last_sale_at timestamptz NOT NULL,
  sale_count integer NOT NULL CHECK (sale_count >= 0),
  monetary_minor bigint NOT NULL CHECK (monetary_minor >= 0),
  currency text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_stats_pkey PRIMARY KEY (tenant_id, customer_id),
  CONSTRAINT customer_stats_customer_fk FOREIGN KEY (tenant_id, customer_id) REFERENCES customers.customers (tenant_id, id)
);
-- Segment scan by recency.
CREATE INDEX customer_stats_recency_idx ON customers.customer_stats (tenant_id, last_sale_at);

CREATE TABLE customers.stat_sales (
  tenant_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  -- The customer the sale named (resolved again at void time). Null when a void arrived before its sale.
  customer_id uuid,
  payable_minor bigint NOT NULL DEFAULT 0 CHECK (payable_minor >= 0),
  -- The sale's currency: a void subtracts money only from a stats row of the same currency (merge can fold a sale's
  -- count into an owner whose money total is in another currency).
  currency text,
  -- false: the sale was not counted (currency differs from the stored one, or it was voided first)
  applied boolean NOT NULL,
  voided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stat_sales_pkey PRIMARY KEY (tenant_id, sale_id)
);

CREATE TABLE customers.campaigns (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 150 AND subject !~ '[\r\n]'),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  recency_days integer CHECK (recency_days BETWEEN 1 AND 3650),
  min_frequency integer CHECK (min_frequency >= 1),
  min_monetary_minor bigint CHECK (min_monetary_minor >= 0),
  group_id uuid,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'queued', 'sending', 'sent')),
  sent_count integer NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  skipped_count integer NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  queued_at timestamptz,
  sent_at timestamptz,
  CONSTRAINT campaigns_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT campaigns_group_fk FOREIGN KEY (tenant_id, group_id) REFERENCES customers.groups (tenant_id, id)
);
-- List newest first; the worker finds open work by status.
CREATE INDEX campaigns_created_idx ON customers.campaigns (tenant_id, created_at DESC, id DESC);
CREATE INDEX campaigns_open_idx ON customers.campaigns (status, created_at) WHERE status IN ('queued', 'sending');

CREATE TABLE customers.campaign_deliveries (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CONSTRAINT campaign_deliveries_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT campaign_deliveries_uq UNIQUE (tenant_id, campaign_id, customer_id),
  CONSTRAINT campaign_deliveries_campaign_fk FOREIGN KEY (tenant_id, campaign_id) REFERENCES customers.campaigns (tenant_id, id),
  CONSTRAINT campaign_deliveries_customer_fk FOREIGN KEY (tenant_id, customer_id) REFERENCES customers.customers (tenant_id, id)
);
-- Deliveries by campaign and status (stale-pending sweep, completion check); the UNIQUE index covers the anti-join.
CREATE INDEX campaign_deliveries_status_idx ON customers.campaign_deliveries (tenant_id, campaign_id, status);

ALTER TABLE "customers"."customer_stats" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."customer_stats" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."customer_stats" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "customers"."stat_sales" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."stat_sales" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."stat_sales" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "customers"."campaigns" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."campaigns" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."campaigns" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "customers"."campaign_deliveries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."campaign_deliveries" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."campaign_deliveries" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Least privilege. wb_app: campaigns (insert, edit while draft, queue), stats only through merge (fold), deliveries and
-- stat_sales read-only (audience count reads stats). wb_worker: only what the consumer and the send job write.
REVOKE UPDATE, DELETE, TRUNCATE ON customers.customer_stats, customers.stat_sales, customers.campaigns, customers.campaign_deliveries FROM wb_app;
REVOKE INSERT ON customers.stat_sales, customers.campaign_deliveries FROM wb_app;
GRANT UPDATE (name, subject, body, recency_days, min_frequency, min_monetary_minor, group_id, status, queued_at, updated_at)
  ON customers.campaigns TO wb_app;
-- merge folds the source's stats into the target (upsert) and drops the source row
GRANT UPDATE (last_sale_at, sale_count, monetary_minor, updated_at) ON customers.customer_stats TO wb_app;
GRANT DELETE ON customers.customer_stats TO wb_app;
-- erase drops the customer's stats row and detaches their sales from the erased id
GRANT UPDATE (customer_id) ON customers.stat_sales TO wb_app;

GRANT USAGE ON SCHEMA customers TO wb_worker;
-- exactly the columns the consumer (alias resolution) and the send job (audience, decrypt) read
GRANT SELECT (tenant_id, id, group_id, email_enc, erased_at, merged_at, merged_into) ON customers.customers TO wb_worker;
GRANT SELECT (tenant_id, id, customer_id, purpose, granted, recorded_at) ON customers.consents TO wb_worker;
GRANT SELECT ON customers.tenant_deks TO wb_worker;
GRANT SELECT, INSERT ON customers.customer_stats, customers.stat_sales TO wb_worker;
GRANT UPDATE (last_sale_at, sale_count, monetary_minor, updated_at) ON customers.customer_stats TO wb_worker;
GRANT UPDATE (applied, voided_at) ON customers.stat_sales TO wb_worker;
GRANT SELECT ON customers.campaigns TO wb_worker;
GRANT UPDATE (status, sent_count, skipped_count, failed_count, sent_at, updated_at) ON customers.campaigns TO wb_worker;
GRANT SELECT, INSERT ON customers.campaign_deliveries TO wb_worker;
GRANT UPDATE (status, sent_at) ON customers.campaign_deliveries TO wb_worker;
-- a not-sent claim (consent withdrawn before its turn, or a retryable mail error) is deleted so it can be claimed again
GRANT DELETE ON customers.campaign_deliveries TO wb_worker;
-- Find open campaigns across tenants (SELECT only, wb_worker only); every write stays tenant-scoped.
CREATE POLICY worker_jobs_read ON customers.campaigns FOR SELECT TO wb_worker USING (true);
