-- billing 0003: what platform staff need to edit plans, grant, and extend trials (P2-09 #25).
--   * plan_prices: price per currency (LKR, USD first), minor units. Platform rows (tenant_id NULL), like plan_features.
--   * Plan edits write platform rows inside withPlatformTx (app.platform = 'on', NO tenant). The extra policies below
--     open exactly that: they need the platform flag AND an empty tenant, so a tenant-scoped transaction never matches.
--   * subscriptions get a platform-only SELECT (the tenants on a plan), so a plan edit can fan out per tenant.
--   * wb_app gets the writes it needs, column-level on subscriptions. Plans themselves stay read-only.
CREATE TABLE billing.plan_prices (
  tenant_id uuid,
  plan_id uuid NOT NULL REFERENCES billing.plans (id),
  currency text NOT NULL CHECK (currency IN ('LKR', 'USD')),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  CONSTRAINT plan_prices_pkey PRIMARY KEY (plan_id, currency)
);

-- Tenants READ platform rows but must never write them: reads come from a SELECT-only policy, and the FOR ALL policy is
-- tenant-only (a USING that admitted tenant_id IS NULL would let a tenant DELETE platform rows now that wb_app has DELETE).
ALTER TABLE billing.plan_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.plan_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.plan_prices
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_rows_read ON billing.plan_prices FOR SELECT
  USING (tenant_id IS NULL AND nullif(current_setting('app.tenant_id', true), '') IS NOT NULL);

DROP POLICY tenant_isolation ON billing.plan_features;
CREATE POLICY tenant_isolation ON billing.plan_features
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_rows_read ON billing.plan_features FOR SELECT
  USING (tenant_id IS NULL AND nullif(current_setting('app.tenant_id', true), '') IS NOT NULL);

CREATE POLICY platform_write ON billing.plan_features
  USING (tenant_id IS NULL AND current_setting('app.platform', true) = 'on'
    AND coalesce(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id IS NULL AND current_setting('app.platform', true) = 'on'
    AND coalesce(current_setting('app.tenant_id', true), '') = '');
CREATE POLICY platform_write ON billing.plan_prices
  USING (tenant_id IS NULL AND current_setting('app.platform', true) = 'on'
    AND coalesce(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id IS NULL AND current_setting('app.platform', true) = 'on'
    AND coalesce(current_setting('app.tenant_id', true), '') = '');
CREATE POLICY platform_read ON billing.subscriptions FOR SELECT
  USING (current_setting('app.platform', true) = 'on' AND coalesce(current_setting('app.tenant_id', true), '') = '');

-- "Which tenants are on this plan" (plan edit fan-out): subscriptions_plan_idx leads with tenant_id, so it cannot serve it.
CREATE INDEX subscriptions_plan_only_idx ON billing.subscriptions (plan_id);

GRANT SELECT ON billing.plan_prices TO wb_app, wb_worker;
GRANT INSERT, UPDATE, DELETE ON billing.plan_features, billing.plan_prices TO wb_app;
GRANT INSERT ON billing.entitlement_grants TO wb_app;
GRANT UPDATE (ends_at) ON billing.entitlement_grants TO wb_app;
GRANT INSERT ON billing.subscriptions TO wb_app;
GRANT UPDATE (trial_ends_at, entitlements_version, updated_at) ON billing.subscriptions TO wb_app;
