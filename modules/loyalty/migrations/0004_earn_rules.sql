-- loyalty: earn rules and the variant to category projection (P2-05e, ADR 0029 decision 3).
--   * earn_rules: operator-managed (wb_app, If-Match on version). One ACTIVE rule per (kind, target). Rules are never deleted:
--     deactivate with active = false. Window: starts_at inclusive, ends_at exclusive.
--   * variant_categories: projection of catalog.variant.upserted, written only by the consumer (wb_worker); source_time
--     gives last-writer-wins so an older event never overwrites a newer row.
--   * sale_postings.earn_bps: net-weighted effective line rate of the sale (audit). Reversals pro-rate on points_earned,
--     so they already use the rate the sale earned at.
CREATE TABLE loyalty.earn_rules (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('category', 'promotion')),
  target_id uuid NOT NULL,
  multiplier_bps integer NOT NULL CHECK (multiplier_bps BETWEEN 10000 AND 100000),
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT earn_rules_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT earn_rules_window_chk CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at)
);
-- One active rule per target; also the sale path's "active rules of a tenant" scan and the console list.
CREATE UNIQUE INDEX earn_rules_active_uq ON loyalty.earn_rules (tenant_id, kind, target_id) WHERE active;

CREATE TABLE loyalty.variant_categories (
  tenant_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  category_ids uuid[] NOT NULL DEFAULT '{}',
  source_time timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT variant_categories_pkey PRIMARY KEY (tenant_id, variant_id)
);

ALTER TABLE loyalty.sale_postings ADD COLUMN earn_bps integer CHECK (earn_bps IS NULL OR earn_bps >= 10000);

ALTER TABLE "loyalty"."earn_rules" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."earn_rules" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."earn_rules" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."variant_categories" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."variant_categories" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."variant_categories" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Least privilege, as 0001: no delete anywhere; only the mutable rule columns are updatable.
REVOKE UPDATE, DELETE, TRUNCATE ON loyalty.earn_rules, loyalty.variant_categories FROM wb_app;
REVOKE INSERT ON loyalty.variant_categories FROM wb_app;
GRANT UPDATE (multiplier_bps, starts_at, ends_at, active, version, updated_at) ON loyalty.earn_rules TO wb_app;
GRANT SELECT ON loyalty.earn_rules TO wb_worker;
GRANT SELECT, INSERT, UPDATE (category_ids, source_time, updated_at) ON loyalty.variant_categories TO wb_worker;
