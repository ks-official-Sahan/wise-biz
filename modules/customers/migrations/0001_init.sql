-- customers: customer profiles with encrypted PII, groups, addresses and consent records (P2-05a).
--   * Phone, email, note and addresses are AES-256-GCM ciphertext (envelope: per-tenant DEK wrapped by a KEK held outside
--     the database). Lookup uses an HMAC of the normalized value under a per-tenant key, so equal phones in two tenants
--     never produce the same hash and the hash cannot be brute-forced without that key.
--   * tenant_id leads every key and index; RLS is forced. Keys and consents are append-only (INSERT + SELECT only).
CREATE SCHEMA customers AUTHORIZATION wb_migrator;
GRANT USAGE ON SCHEMA customers TO wb_app;

CREATE TABLE customers.tenant_keys (
  tenant_id uuid PRIMARY KEY,
  lookup_key_wrapped bytea NOT NULL,
  kek_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers.tenant_deks (
  tenant_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  dek_wrapped bytea NOT NULL,
  kek_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_deks_pkey PRIMARY KEY (tenant_id, version)
);

CREATE TABLE customers.groups (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT groups_pkey PRIMARY KEY (tenant_id, id)
);
-- One live group per name (case-insensitive); an archived name can be reused.
CREATE UNIQUE INDEX groups_name_uq ON customers.groups (tenant_id, lower(name)) WHERE archived_at IS NULL;

CREATE TABLE customers.customers (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  display_name text CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 200),
  group_id uuid,
  -- Lowercased name, stored so the list queries can use indexes under RLS: lower() is not leakproof, so a predicate on
  -- lower(display_name) cannot be an index condition for a role that is subject to row security.
  -- COLLATE "C": the prefix search (name_key ^@ $q) gets planner-derived >= / < bounds on a C-collated btree, and those
  -- comparisons are leakproof, so one index serves both the prefix range and the keyset order.
  name_key text COLLATE "C" GENERATED ALWAYS AS (lower(display_name)) STORED,
  phone_hash bytea,
  phone_enc bytea,
  email_hash bytea,
  email_enc bytea,
  note_enc bytea,
  -- Per-field HLC stamp (serialized) for last-writer-wins merge of offline edits.
  field_hlc jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(field_hlc) = 'object'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  erased_at timestamptz,
  CONSTRAINT customers_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT customers_group_fk FOREIGN KEY (tenant_id, group_id) REFERENCES customers.groups (tenant_id, id),
  CONSTRAINT customers_erased_chk CHECK (
    erased_at IS NULL OR (display_name IS NULL AND phone_hash IS NULL AND phone_enc IS NULL
      AND email_hash IS NULL AND email_enc IS NULL AND note_enc IS NULL)),
  CONSTRAINT customers_name_chk CHECK (display_name IS NOT NULL OR erased_at IS NOT NULL),
  CONSTRAINT customers_phone_pair_chk CHECK ((phone_hash IS NULL) = (phone_enc IS NULL)),
  CONSTRAINT customers_email_pair_chk CHECK ((email_hash IS NULL) = (email_enc IS NULL))
);
-- Lookup by phone / email hash; also the duplicate guard.
CREATE UNIQUE INDEX customers_phone_uq ON customers.customers (tenant_id, phone_hash) WHERE phone_hash IS NOT NULL;
CREATE UNIQUE INDEX customers_email_uq ON customers.customers (tenant_id, email_hash) WHERE email_hash IS NOT NULL;
-- Prefix search (name_key ^@ $q) and keyset-ordered list (ORDER BY name_key, id), both bytewise in collation "C".
CREATE INDEX customers_name_idx ON customers.customers (tenant_id, name_key, id)
  WHERE erased_at IS NULL;
CREATE INDEX customers_group_idx ON customers.customers (tenant_id, group_id) WHERE group_id IS NOT NULL;

CREATE TABLE customers.addresses (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  data_enc bytea NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT addresses_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT addresses_customer_fk FOREIGN KEY (tenant_id, customer_id) REFERENCES customers.customers (tenant_id, id)
);
CREATE INDEX addresses_customer_idx ON customers.addresses (tenant_id, customer_id);

CREATE TABLE customers.consents (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('marketing_email', 'marketing_sms', 'loyalty')),
  granted boolean NOT NULL,
  source text NOT NULL CHECK (source IN ('pos', 'console', 'storefront', 'import')),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT consents_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT consents_customer_fk FOREIGN KEY (tenant_id, customer_id) REFERENCES customers.customers (tenant_id, id)
);
CREATE INDEX consents_customer_idx ON customers.consents (tenant_id, customer_id, purpose, recorded_at DESC);

ALTER TABLE "customers"."tenant_keys" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."tenant_keys" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."tenant_keys" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "customers"."tenant_deks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."tenant_deks" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."tenant_deks" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "customers"."groups" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."groups" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."groups" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "customers"."customers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."customers" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."customers" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "customers"."addresses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."addresses" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."addresses" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "customers"."consents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customers"."consents" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "customers"."consents" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Least privilege: default privileges give wb_app SELECT, INSERT, UPDATE, DELETE on every new table, so revoke the rest
-- here and add back only what the use cases do. Keys and consents are INSERT + SELECT only (consents are evidence).
REVOKE UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA customers FROM wb_app;
GRANT UPDATE (display_name, group_id, phone_hash, phone_enc, email_hash, email_enc, note_enc, field_hlc, updated_at, erased_at)
  ON customers.customers TO wb_app;
GRANT UPDATE (name, archived_at, updated_at) ON customers.groups TO wb_app;
GRANT UPDATE (is_default) ON customers.addresses TO wb_app;
GRANT DELETE ON customers.addresses TO wb_app;
