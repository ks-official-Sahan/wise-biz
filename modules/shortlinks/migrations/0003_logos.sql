-- shortlinks: the business logo shown on the public receipt page (`/r/<CODE>`).
--
-- Decisions:
--   * A projection of theming.logo.changed@v1, written by the receipt-links consumer (wb_worker, app.tenant_id set).
--     Shortlinks never reads theming's tables: the event carries the object key.
--   * One row per tenant. Only the light logo: the page has a white card. A null key is a removed logo; the row stays
--     as a tombstone so an older, redelivered event cannot bring the logo back (no DELETE grant).
--   * The version guard makes the upsert idempotent and order-safe: only a newer version overwrites.
--   * The key must sit under the row's own tenant prefix, so the page can never serve another tenant's object.
--   * The page reads it only through shortlinks.logo_by_code, which resolves the tenant from the receipt code.
CREATE TABLE shortlinks.tenant_logos (
  tenant_id uuid NOT NULL,
  light_key text CHECK (
    light_key IS NULL
    OR (
      starts_with(light_key, 'tenants/' || tenant_id::text || '/logo/')
      AND light_key ~ '^tenants/[0-9a-f-]{36}/logo/[0-9a-f-]{36}\.(png|jpg|webp)$'
    )
  ),
  version integer NOT NULL CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_logos_pkey PRIMARY KEY (tenant_id)
);

-- RLS: exact output of rlsSql() from @wise-biz/db.
ALTER TABLE "shortlinks"."tenant_logos" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "shortlinks"."tenant_logos" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "shortlinks"."tenant_logos" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Owner-only read path for logo_by_code. Not reachable by wb_app or PUBLIC (rls-check: the policy names neither).
CREATE POLICY public_lookup ON "shortlinks"."tenant_logos" FOR SELECT TO wb_migrator
  USING ("tenant_id" = nullif(current_setting('shortlinks.public_tenant', true), '')::uuid);

-- Public lookup: the logo of the tenant that owns a receipt code. No row when the code is malformed, unknown, or the
-- tenant has no logo. SECURITY DEFINER (owner wb_migrator), pinned search_path, VOLATILE (it sets GUCs).
CREATE FUNCTION shortlinks.logo_by_code(p_code text)
  RETURNS TABLE (light_key text, version integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = shortlinks, pg_catalog, pg_temp AS $$
DECLARE
  t uuid;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[0-9A-HJKMNP-TV-Z]{10}$' THEN
    RETURN;
  END IF;
  -- Transaction-local: each owner policy admits exactly this code, then exactly its tenant.
  PERFORM set_config('shortlinks.public_code', p_code, true);
  SELECT r.tenant_id INTO t FROM shortlinks.receipt_links r WHERE r.code = p_code;
  IF t IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('shortlinks.public_tenant', t::text, true);
  RETURN QUERY SELECT l.light_key, l.version FROM shortlinks.tenant_logos l
    WHERE l.tenant_id = t AND l.light_key IS NOT NULL;
END $$;

-- Least privilege. The consumer upserts: ON CONFLICT DO UPDATE reads the columns it sets (excluded.*) and its WHERE,
-- so wb_worker needs SELECT on those (its own tenant's row only, by RLS). wb_app reads only through the function.
REVOKE ALL ON shortlinks.tenant_logos FROM wb_app, wb_worker;
GRANT INSERT, UPDATE (light_key, version, updated_at), SELECT (tenant_id, light_key, version, updated_at)
  ON shortlinks.tenant_logos TO wb_worker;
REVOKE ALL ON FUNCTION shortlinks.logo_by_code(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shortlinks.logo_by_code(text) TO wb_app;
