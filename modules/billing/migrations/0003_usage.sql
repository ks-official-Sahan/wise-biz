-- billing usage metering (P2-09 #34): counters per tenant per calendar month, filled by the billing consumer from
-- sales.sale.completed and sales.shift.opened. Quota limits (insights.ai, api.public) come from plan_features rows set later by a platform admin: none seeded.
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
