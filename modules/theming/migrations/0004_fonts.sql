-- A business's own body font (theming.md "Fonts": upload, owner confirms licence, WOFF2 only, size limit).
-- It overrides the curated body font in the theme; the curated one stays as the fallback, and the numeric font
-- stays curated because an upload's tabular figures cannot be checked without parsing OpenType tables.
-- body_key names an object under tenants/<tenant>/font/; old objects stay, like logos.
CREATE TABLE theming.fonts (
  id uuid NOT NULL DEFAULT uuidv7(),
  tenant_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  body_key text CHECK (length(body_key) <= 200),
  name text CHECK (length(name) <= 60),
  licence_confirmed_by uuid,
  licence_confirmed_at timestamptz,
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fonts_pkey PRIMARY KEY (tenant_id, id),
  -- A saved font always carries who confirmed its licence, and when.
  CONSTRAINT fonts_licence_chk CHECK (
    body_key IS NULL OR (name IS NOT NULL AND licence_confirmed_by IS NOT NULL AND licence_confirmed_at IS NOT NULL)
  )
);
CREATE UNIQUE INDEX fonts_tenant_idx ON theming.fonts (tenant_id);

ALTER TABLE "theming"."fonts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "theming"."fonts" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "theming"."fonts" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE UPDATE, DELETE, TRUNCATE ON theming.fonts FROM wb_app;
GRANT UPDATE (version, body_key, name, licence_confirmed_by, licence_confirmed_at, updated_by, updated_at)
  ON theming.fonts TO wb_app;
