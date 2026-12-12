-- In-store EAN-13 labels (prefix 20-29: item code + weight, price or count), one layout list per business
-- (payments-hardware.md "Custom barcode products"). No row = the built-in layout on tills; an empty list = no labels.
-- The list is small (at most 10 prefixes) and read whole, so it is one jsonb value, validated by the API.
CREATE TABLE catalog.barcode_rules (
  tenant_id uuid NOT NULL,
  rules jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'array' AND jsonb_array_length(rules) <= 10),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  CONSTRAINT barcode_rules_pkey PRIMARY KEY (tenant_id)
);

-- RLS: exact output of rlsSql() from @wise-biz/db.
ALTER TABLE "catalog"."barcode_rules" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "catalog"."barcode_rules" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "catalog"."barcode_rules" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT ON catalog.barcode_rules TO wb_app;
GRANT UPDATE (rules, version, updated_at, updated_by) ON catalog.barcode_rules TO wb_app;
