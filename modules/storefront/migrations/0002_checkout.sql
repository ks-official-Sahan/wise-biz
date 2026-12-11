-- storefront checkout (P2-07c): pickup settings, email sign-in codes, shopper sessions.
--
-- Decisions:
--   * Pay-at-pickup only (hosted payment is P2-08). The tenant picks ONE branch + stock location for web orders;
--     checkout is off until both are set.
--   * No email or code is stored in clear: email_hash = HMAC(secret, tenant:email), code_hash = HMAC(secret, id:code).
--     A code lives 10 minutes and allows 5 tries (the CHECK is the backstop for the app's cap).
--   * A session is a random 256-bit token; only its sha256 is stored. Sign-out deletes the row.
ALTER TABLE storefront.sites
  ADD COLUMN pickup_branch_id uuid,
  ADD COLUMN pickup_location_id uuid,
  ADD CONSTRAINT sites_pickup_chk CHECK ((pickup_branch_id IS NULL) = (pickup_location_id IS NULL));

CREATE TABLE storefront.shopper_otps (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  email_hash text NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopper_otps_pkey PRIMARY KEY (tenant_id, id)
);
-- Latest code per email (verify) and the per-email send throttle.
CREATE INDEX shopper_otps_email_idx ON storefront.shopper_otps (tenant_id, email_hash, created_at DESC);

CREATE TABLE storefront.shopper_sessions (
  tenant_id uuid NOT NULL,
  token_hash text NOT NULL,
  customer_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopper_sessions_pkey PRIMARY KEY (tenant_id, token_hash)
);

-- RLS: exact output of rlsSql() from @wise-biz/db.
ALTER TABLE "storefront"."shopper_otps" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "storefront"."shopper_otps" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "storefront"."shopper_otps" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "storefront"."shopper_sessions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "storefront"."shopper_sessions" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "storefront"."shopper_sessions" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Least privilege: codes are never deleted by the API (expired rows are pruned by the worker later); sessions are
-- deleted on sign-out.
REVOKE ALL ON storefront.shopper_otps, storefront.shopper_sessions FROM wb_app, wb_worker;
GRANT SELECT, INSERT, UPDATE ON storefront.shopper_otps TO wb_app;
GRANT SELECT, INSERT, DELETE ON storefront.shopper_sessions TO wb_app;
