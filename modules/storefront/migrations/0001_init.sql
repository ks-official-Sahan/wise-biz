-- storefront: one public web store per tenant (P2-07a).
--
-- Decisions:
--   * One row per tenant (PK tenant_id). `subdomain` is GLOBALLY unique: it is the public lookup key under
--     STOREFRONT_BASE_DOMAIN. `custom_domain` is globally unique too, and serves only once verified (P2-07d).
--   * The public storefront request has no tenant. It is resolved only through storefront.tenant_by_host
--     (SECURITY DEFINER, owned by wb_migrator), which returns the tenant id of an ENABLED site and nothing else.
--   * FORCE RLS applies to the owner too, so the function needs a narrow owner-only SELECT policy keyed on a
--     transaction-local GUC that the function sets to its own argument (same shape as shortlinks.receipt_by_code).
CREATE SCHEMA storefront AUTHORIZATION wb_migrator;
GRANT USAGE ON SCHEMA storefront TO wb_app, wb_worker;

CREATE TABLE storefront.sites (
  tenant_id uuid NOT NULL,
  subdomain text NOT NULL CHECK (subdomain ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
  custom_domain text CHECK (custom_domain IS NULL OR (length(custom_domain) <= 253 AND custom_domain = lower(custom_domain))),
  domain_verified_at timestamptz,
  verify_token text,
  enabled boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sites_pkey PRIMARY KEY (tenant_id),
  -- Global public lookup keys; their unique indexes serve tenant_by_host.
  CONSTRAINT sites_subdomain_key UNIQUE (subdomain),
  CONSTRAINT sites_custom_domain_key UNIQUE (custom_domain)
);

-- RLS: exact output of rlsSql() from @wise-biz/db.
ALTER TABLE "storefront"."sites" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "storefront"."sites" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "storefront"."sites" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Owner-only read path for tenant_by_host. Not reachable by wb_app or PUBLIC (the policy names neither).
CREATE POLICY host_lookup ON "storefront"."sites" FOR SELECT TO wb_migrator
  USING ("subdomain" = nullif(current_setting('storefront.host', true), '')
      OR "custom_domain" = nullif(current_setting('storefront.host', true), ''));

-- Public host lookup: exactly one of the two arguments is used. SECURITY DEFINER (owner wb_migrator), pinned
-- search_path, VOLATILE (it sets a GUC). Disabled sites and unverified custom domains resolve to NULL.
CREATE FUNCTION storefront.tenant_by_host(p_subdomain text, p_domain text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = storefront, pg_catalog, pg_temp AS $$
DECLARE
  t uuid;
BEGIN
  IF p_subdomain IS NOT NULL THEN
    IF p_subdomain !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' THEN
      RETURN NULL;
    END IF;
    PERFORM set_config('storefront.host', p_subdomain, true);
    SELECT tenant_id INTO t FROM storefront.sites WHERE subdomain = p_subdomain AND enabled;
    RETURN t;
  END IF;
  IF p_domain IS NULL OR length(p_domain) > 253 THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('storefront.host', p_domain, true);
  SELECT tenant_id INTO t FROM storefront.sites
    WHERE custom_domain = p_domain AND enabled AND domain_verified_at IS NOT NULL;
  RETURN t;
END $$;

-- Least privilege: the API manages its own tenant's row (RLS); nobody deletes; the worker needs nothing.
REVOKE ALL ON storefront.sites FROM wb_app, wb_worker;
GRANT SELECT, INSERT, UPDATE ON storefront.sites TO wb_app;
REVOKE ALL ON FUNCTION storefront.tenant_by_host(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION storefront.tenant_by_host(text, text) TO wb_app;
