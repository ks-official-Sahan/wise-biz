-- Tax collected by rate (VAT 18%, SSCL 2.5%...). The sale carries its tax split by rule, kept on the fact so a rebuild
-- re-reads it. Facts from before this migration carry none and count only in the day's tax total.
ALTER TABLE reporting.sale_facts ADD COLUMN taxes jsonb NOT NULL DEFAULT '[]';

-- The rate is in the key: a rule whose rate changes mid-range shows as two rows, one per rate.
CREATE TABLE reporting.rollup_tax_day (
  tenant_id uuid NOT NULL,
  business_date date NOT NULL,
  branch_id uuid NOT NULL,
  currency text NOT NULL,
  rule_id text NOT NULL,
  rate_bps integer NOT NULL,
  name text NOT NULL,
  base_minor bigint NOT NULL DEFAULT 0,
  tax_minor bigint NOT NULL DEFAULT 0,
  sales_count integer NOT NULL DEFAULT 0,
  CONSTRAINT rollup_tax_day_pkey PRIMARY KEY (tenant_id, business_date, branch_id, currency, rule_id, rate_bps)
);
ALTER TABLE reporting.rollup_tax_day ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting.rollup_tax_day FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reporting.rollup_tax_day
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT ON reporting.rollup_tax_day TO wb_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON reporting.rollup_tax_day TO wb_worker;
-- A rebuild runs in the app's own tenant transaction (see 0001).
GRANT INSERT, UPDATE, DELETE ON reporting.rollup_tax_day TO wb_app;
