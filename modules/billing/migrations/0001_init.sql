-- billing: plans, plan features, subscriptions, entitlement grants (P2-09 #24 tracer; ADRs 0038-0040).
--   * plans / plan_features are PLATFORM rows: tenant_id IS NULL. Every row is still under FORCE RLS so rls-check holds:
--     a tenant reads platform rows plus its own, and WITH CHECK (tenant_id = app.tenant_id) means no tenant can write a
--     platform row. The seed below runs before RLS is enabled. Per-tenant (custom enterprise) plans are future rows
--     with tenant_id set.
--   * wb_app gets SELECT only: no billing use case writes yet (platform console + invoices are later steps).
--   * subscriptions.entitlements_version is bumped by trigger on any grant or plan/status change (mirrors
--     tenancy.permissions_version); the billing.entitlements.changed event carries it.
CREATE SCHEMA billing AUTHORIZATION wb_migrator;
GRANT USAGE ON SCHEMA billing TO wb_app, wb_worker;

CREATE TABLE billing.plans (
  tenant_id uuid,
  id uuid PRIMARY KEY,
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{1,31}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  billing_mode text NOT NULL DEFAULT 'fixed' CHECK (billing_mode IN ('fixed', 'payg')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX plans_code_uq ON billing.plans (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'), code);

CREATE TABLE billing.plan_features (
  tenant_id uuid,
  plan_id uuid NOT NULL REFERENCES billing.plans (id),
  key text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  -- Limit keys only. unlimited is a distinct value, never a big number.
  limit_value integer CHECK (limit_value IS NULL OR limit_value >= 0),
  unlimited boolean NOT NULL DEFAULT false,
  CONSTRAINT plan_features_pkey PRIMARY KEY (plan_id, key),
  CONSTRAINT plan_features_unlimited_ck CHECK (NOT unlimited OR limit_value IS NULL)
);

CREATE TABLE billing.subscriptions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  plan_id uuid NOT NULL REFERENCES billing.plans (id),
  status text NOT NULL CHECK (status IN ('trialing', 'active', 'past_due', 'grace', 'suspended', 'canceled')),
  trial_ends_at timestamptz,
  current_period_end timestamptz,
  entitlements_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT subscriptions_pkey PRIMARY KEY (tenant_id, id),
  -- One subscription per tenant; also the lookup index for the entitlement load.
  CONSTRAINT subscriptions_tenant_uq UNIQUE (tenant_id)
);
-- FK lookup (plan_id) for plan usage reports; tenant_id first.
CREATE INDEX subscriptions_plan_idx ON billing.subscriptions (tenant_id, plan_id);

CREATE TABLE billing.entitlement_grants (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  key text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  limit_value integer CHECK (limit_value IS NULL OR limit_value >= 0),
  unlimited boolean NOT NULL DEFAULT false,
  source text NOT NULL CHECK (source IN ('manual', 'promo')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT entitlement_grants_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT entitlement_grants_unlimited_ck CHECK (NOT unlimited OR limit_value IS NULL),
  CONSTRAINT entitlement_grants_window_ck CHECK (ends_at IS NULL OR ends_at > starts_at)
);
-- The per-tenant load reads every grant of one tenant (the resolver filters by time).
CREATE INDEX entitlement_grants_tenant_idx ON billing.entitlement_grants (tenant_id, key);

CREATE FUNCTION billing.bump_entitlements_version() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing AS $$
BEGIN
  IF TG_TABLE_NAME = 'subscriptions' THEN
    IF NEW.plan_id IS DISTINCT FROM OLD.plan_id OR NEW.status IS DISTINCT FROM OLD.status THEN
      NEW.entitlements_version := OLD.entitlements_version + 1;
      NEW.updated_at := now();
    END IF;
    RETURN NEW;
  END IF;
  UPDATE billing.subscriptions SET entitlements_version = entitlements_version + 1, updated_at = now()
  WHERE tenant_id = coalesce(NEW.tenant_id, OLD.tenant_id);
  RETURN NULL;
END $$;
CREATE TRIGGER subscriptions_bump BEFORE UPDATE ON billing.subscriptions
  FOR EACH ROW EXECUTE FUNCTION billing.bump_entitlements_version();
CREATE TRIGGER grants_bump AFTER INSERT OR UPDATE OR DELETE ON billing.entitlement_grants
  FOR EACH ROW EXECUTE FUNCTION billing.bump_entitlements_version();

-- Seed platform plans. Fixed UUIDv7s so later migrations and tests can name them.
INSERT INTO billing.plans (id, code, name, billing_mode) VALUES
  ('01a27a53-b3be-745c-98a5-4ea7f017e1ae', 'trial', 'Trial', 'fixed'),
  ('01a27a53-b480-71c7-b114-8d55e19f299a', 'starter', 'Starter', 'fixed'),
  ('01a27a53-b485-7363-8b2b-f12dcf61b0ec', 'growth', 'Growth', 'fixed'),
  ('01a27a53-b485-7364-afa9-1cbd6b7539c9', 'enterprise', 'Enterprise', 'fixed'),
  ('01a27a53-b485-7365-9187-315526c242e3', 'payg', 'Pay-as-you-go', 'payg');

-- Matrix from docs/features/subscriptions.md. Absent key = off. Values the doc leaves open (users, exports) are
-- assumptions, editable by a platform admin later.
INSERT INTO billing.plan_features (plan_id, key, enabled, limit_value, unlimited)
SELECT p.id, f.key, true, f.limit_value, f.unlimited
FROM billing.plans p
JOIN (VALUES
  ('trial', 'branches.max', 1, false), ('trial', 'terminals.max', 2, false), ('trial', 'users.max', 5, false),
  ('trial', 'exports.max_rows', 10000, false),
  ('trial', 'inventory.batches', NULL, false), ('trial', 'inventory.transfers', NULL, false),
  ('trial', 'loyalty', NULL, false), ('trial', 'storefront', NULL, false), ('trial', 'analytics.advanced', NULL, false),
  ('starter', 'branches.max', 1, false), ('starter', 'terminals.max', 2, false), ('starter', 'users.max', 5, false),
  ('starter', 'exports.max_rows', 1000, false), ('starter', 'inventory.batches', NULL, false),
  ('growth', 'branches.max', 5, false), ('growth', 'terminals.max', 20, false), ('growth', 'users.max', 50, false),
  ('growth', 'exports.max_rows', 100000, false),
  ('growth', 'inventory.batches', NULL, false), ('growth', 'inventory.transfers', NULL, false),
  ('growth', 'loyalty', NULL, false), ('growth', 'storefront', NULL, false), ('growth', 'analytics.advanced', NULL, false),
  ('enterprise', 'branches.max', NULL, true), ('enterprise', 'terminals.max', NULL, true),
  ('enterprise', 'users.max', NULL, true), ('enterprise', 'exports.max_rows', NULL, true),
  ('enterprise', 'inventory.batches', NULL, false), ('enterprise', 'inventory.transfers', NULL, false),
  ('enterprise', 'loyalty', NULL, false), ('enterprise', 'storefront', NULL, false),
  ('enterprise', 'analytics.advanced', NULL, false), ('enterprise', 'insights.ai', NULL, false),
  ('enterprise', 'mcp.store', NULL, false), ('enterprise', 'integrations.accounting', NULL, false),
  ('enterprise', 'api.public', NULL, false), ('enterprise', 'sso', NULL, false),
  ('enterprise', 'branding.custom_fonts', NULL, false),
  -- payg: Growth features; per-unit charges replace fixed limits (limits unlimited).
  ('payg', 'branches.max', NULL, true), ('payg', 'terminals.max', NULL, true), ('payg', 'users.max', NULL, true),
  ('payg', 'exports.max_rows', 100000, false),
  ('payg', 'inventory.batches', NULL, false), ('payg', 'inventory.transfers', NULL, false),
  ('payg', 'loyalty', NULL, false), ('payg', 'storefront', NULL, false), ('payg', 'analytics.advanced', NULL, false)
) AS f(code, key, limit_value, unlimited) ON f.code = p.code;

-- Platform rows: tenant_id stays NULL. Tenants may read them but never write them.
ALTER TABLE billing.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.plans
  USING (tenant_id IS NULL OR tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE billing.plan_features ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.plan_features FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.plan_features
  USING (tenant_id IS NULL OR tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "billing"."subscriptions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing"."subscriptions" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "billing"."subscriptions" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "billing"."entitlement_grants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing"."entitlement_grants" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "billing"."entitlement_grants" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Least privilege: read-only for the app until billing use cases exist.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA billing FROM wb_app, wb_worker;
