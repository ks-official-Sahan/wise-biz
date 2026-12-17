-- billing 0008: pay-as-you-go (P2-09 #35, ADR 0038).
--   * subscriptions.payg_eligible: set by platform staff; only an eligible tenant may be moved to the payg plan.
--     billing_currency: the currency the monthly usage invoice is issued in (chosen when the tenant is moved).
--   * plan_unit_prices: price per unit per currency, minor units. `key` is the usage counter key. Platform rows like
--     plan_prices. NOT seeded (a business decision): staff set them via PUT /payg/prices.
--   * invoices.usage_period + lines: a usage invoice names the month it bills. The partial unique index is the
--     backstop for "one usage invoice per tenant per period" (the job also checks first).
--   * payg_usage_due(): ids-only discovery for wb_worker (the lifecycle pattern); every write is a tenant tx.
ALTER TABLE billing.subscriptions
  ADD COLUMN payg_eligible boolean NOT NULL DEFAULT false,
  ADD COLUMN billing_currency text CHECK (billing_currency IN ('LKR', 'USD'));
GRANT UPDATE (plan_id, payg_eligible, billing_currency) ON billing.subscriptions TO wb_app;
GRANT UPDATE (payment_due_at) ON billing.subscriptions TO wb_worker;

CREATE TABLE billing.plan_unit_prices (
  tenant_id uuid,
  plan_id uuid NOT NULL REFERENCES billing.plans (id),
  currency text NOT NULL CHECK (currency IN ('LKR', 'USD')),
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_.]{0,63}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  CONSTRAINT plan_unit_prices_pkey PRIMARY KEY (plan_id, currency, key)
);
ALTER TABLE billing.plan_unit_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.plan_unit_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.plan_unit_prices
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_rows_read ON billing.plan_unit_prices FOR SELECT
  USING (tenant_id IS NULL AND nullif(current_setting('app.tenant_id', true), '') IS NOT NULL);
CREATE POLICY platform_write ON billing.plan_unit_prices
  USING (tenant_id IS NULL AND current_setting('app.platform', true) = 'on'
    AND coalesce(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id IS NULL AND current_setting('app.platform', true) = 'on'
    AND coalesce(current_setting('app.tenant_id', true), '') = '');
GRANT SELECT ON billing.plan_unit_prices TO wb_worker;
GRANT SELECT, INSERT, UPDATE ON billing.plan_unit_prices TO wb_app;

ALTER TABLE billing.invoices ADD COLUMN usage_period date, ADD COLUMN lines jsonb;
CREATE UNIQUE INDEX invoices_usage_period_uq ON billing.invoices (tenant_id, usage_period) WHERE usage_period IS NOT NULL;
GRANT SELECT, INSERT ON billing.invoices TO wb_worker;
GRANT EXECUTE ON FUNCTION billing.next_invoice_number() TO wb_worker;

-- Discovery reads three tenant tables across tenants: one flag-gated policy each, for the definer's role only.
CREATE POLICY worker_scan ON billing.usage_counters FOR SELECT TO wb_migrator
  USING (current_setting('billing.worker_scan', true) = 'on');
CREATE POLICY worker_scan ON billing.invoices FOR SELECT TO wb_migrator
  USING (current_setting('billing.worker_scan', true) = 'on');

-- payg tenants with usage in the period and no usage invoice for it yet. Indexes: subscriptions_plan_only_idx,
-- usage_counters_pkey (tenant_id, key, period), invoices_usage_period_uq. Ordered by tenant_id so a batch makes progress.
CREATE FUNCTION billing.payg_usage_due(p_period date, p_limit integer)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing, pg_temp AS $$
BEGIN
  IF p_period IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RETURN;
  END IF;
  PERFORM set_config('billing.worker_scan', 'on', true);
  RETURN QUERY
    SELECT s.tenant_id FROM billing.subscriptions s
      JOIN billing.plans p ON p.id = s.plan_id AND p.billing_mode = 'payg'
     WHERE s.status <> 'canceled' AND s.billing_currency IS NOT NULL
       AND EXISTS (SELECT 1 FROM billing.usage_counters c
                    WHERE c.tenant_id = s.tenant_id AND c.period = p_period AND c.used > 0)
       AND NOT EXISTS (SELECT 1 FROM billing.invoices i
                        WHERE i.tenant_id = s.tenant_id AND i.usage_period = p_period)
     ORDER BY s.tenant_id LIMIT p_limit;
  PERFORM set_config('billing.worker_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION billing.payg_usage_due(date, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.payg_usage_due(date, integer) TO wb_worker;
