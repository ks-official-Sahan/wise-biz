-- Loyalty card design (ADR 0029 item 6): one per business. Holds block layout only, never customer data.
CREATE TABLE theming.card_templates (
  id uuid NOT NULL DEFAULT uuidv7(),
  tenant_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  code text NOT NULL CHECK (code IN ('qr', 'code128')),
  front jsonb NOT NULL CHECK (jsonb_typeof(front) = 'array'),
  back jsonb NOT NULL CHECK (jsonb_typeof(back) = 'array'),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT card_templates_pkey PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX card_templates_tenant_idx ON theming.card_templates (tenant_id);

ALTER TABLE "theming"."card_templates" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "theming"."card_templates" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "theming"."card_templates" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE UPDATE, DELETE, TRUNCATE ON theming.card_templates FROM wb_app;
GRANT UPDATE (version, code, front, back, updated_by, updated_at) ON theming.card_templates TO wb_app;
