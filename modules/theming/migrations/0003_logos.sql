-- Business logos (theming.md "Logo (light/dark) ... receipt logo (monochrome)"): one row per business.
-- light_key/dark_key name objects in the object store (tenants/<tenant>/logo/...); old objects stay, so history
-- and restores never point at a deleted file. The receipt raster is tiny (at most 576 x 240 dots, 17 KB) and rides
-- in the changed event so a till prints it offline.
CREATE TABLE theming.logos (
  id uuid NOT NULL DEFAULT uuidv7(),
  tenant_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  light_key text CHECK (length(light_key) <= 200),
  dark_key text CHECK (length(dark_key) <= 200),
  receipt jsonb CHECK (receipt IS NULL OR jsonb_typeof(receipt) = 'object'),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT logos_pkey PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX logos_tenant_idx ON theming.logos (tenant_id);

ALTER TABLE "theming"."logos" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "theming"."logos" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "theming"."logos" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE UPDATE, DELETE, TRUNCATE ON theming.logos FROM wb_app;
GRANT UPDATE (version, light_key, dark_key, receipt, updated_by, updated_at) ON theming.logos TO wb_app;
