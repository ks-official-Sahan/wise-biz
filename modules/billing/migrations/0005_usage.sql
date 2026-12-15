-- billing usage metering (P2-09 #34): counters per tenant per calendar month, filled by the billing consumer from
-- sales.sale.completed and sales.shift.opened.
--   * usage_seen is the replay guard: one row per metered sale / terminal-day, so a duplicate or replayed event
--     counts once even after the relay pruned its processed-events row. Its PK (tenant_id, ref) is the lookup.
--   * usage_counters PK (tenant_id, key, period) serves the Billing page read and the quota check.
--   * wb_worker writes (the consumer); wb_app only reads (usage bars, quota check).
CREATE TABLE billing.usage_counters (
  tenant_id uuid NOT NULL,
  key text NOT NULL,
  period date NOT NULL,
  used bigint NOT NULL DEFAULT 0 CHECK (used >= 0),
  CONSTRAINT usage_counters_pkey PRIMARY KEY (tenant_id, key, period)
);
CREATE TABLE billing.usage_seen (
  tenant_id uuid NOT NULL,
  ref text NOT NULL,
  CONSTRAINT usage_seen_pkey PRIMARY KEY (tenant_id, ref)
);
ALTER TABLE billing.usage_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.usage_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.usage_counters USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE billing.usage_seen ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.usage_seen FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.usage_seen USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT ON billing.usage_counters TO wb_app;
GRANT SELECT, INSERT, UPDATE ON billing.usage_counters TO wb_worker;
GRANT SELECT, INSERT ON billing.usage_seen TO wb_worker;

-- Monthly quotas on fixed plans. docs/features/subscriptions.md leaves the numbers open: assumptions, editable by a
-- platform admin. Growth, Enterprise and Pay-as-you-go carry no limit row = no quota (PAYG is priced per unit).
-- plan_features is platform data (tenant_id IS NULL): a transient insert policy lets wb_migrator seed it, then it goes.
CREATE POLICY seed_usage_quotas ON billing.plan_features FOR INSERT TO wb_migrator WITH CHECK (true);
INSERT INTO billing.plan_features (plan_id, key, enabled, limit_value, unlimited)
SELECT p.id, f.key, true, f.limit_value, false
FROM billing.plans p
JOIN (VALUES
  ('trial', 'sales.max_per_month', 1000), ('trial', 'terminal_days.max_per_month', 62),
  ('starter', 'sales.max_per_month', 5000), ('starter', 'terminal_days.max_per_month', 62)
) AS f(code, key, limit_value) ON f.code = p.code
WHERE p.tenant_id IS NULL;
DROP POLICY seed_usage_quotas ON billing.plan_features;
