-- shortlinks: public pay links (`/p/<CODE>`, CODE = 26 random Crockford base32 characters, 130 bits).
--
-- Decisions:
--   * Written by payments' POST /v1/payments/links inside its command transaction (wb_app, app.tenant_id set), so
--     the link row, the audit row and the outbox event commit together. wb_app gets INSERT and nothing else.
--   * `code` is GLOBALLY unique: the public page has no tenant. The lookup runs only through
--     shortlinks.pay_link_by_code (SECURITY DEFINER, owned by wb_migrator), same pattern as receipt_by_code.
--   * The page reads the tenant from the returned row, never from the request.
--   * Expiry is checked by the caller against its clock; the function returns expires_at.
CREATE TABLE shortlinks.pay_links (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[0-9A-HJKMNP-TV-Z]{26}$'),
  order_id uuid NOT NULL,
  -- Null: whatever is due when the shopper opens the link.
  amount_minor bigint CHECK (amount_minor IS NULL OR amount_minor > 0),
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pay_links_pkey PRIMARY KEY (tenant_id, id),
  -- Global: the public lookup key. Its unique index serves pay_link_by_code.
  CONSTRAINT pay_links_code_key UNIQUE (code)
);

-- RLS: exact output of rlsSql() from @wise-biz/db.
ALTER TABLE "shortlinks"."pay_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "shortlinks"."pay_links" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "shortlinks"."pay_links" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Owner-only read path for pay_link_by_code. Not reachable by wb_app or PUBLIC (rls-check: the policy names neither).
CREATE POLICY public_lookup ON "shortlinks"."pay_links" FOR SELECT TO wb_migrator
  USING ("code" = nullif(current_setting('shortlinks.pay_code', true), ''));

-- Public lookup. SECURITY DEFINER (owner wb_migrator), pinned search_path, VOLATILE (it sets a GUC).
CREATE FUNCTION shortlinks.pay_link_by_code(p_code text)
  RETURNS TABLE (tenant_id uuid, id uuid, order_id uuid, amount_minor bigint, expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = shortlinks, pg_catalog, pg_temp AS $$
BEGIN
  IF p_code IS NULL OR p_code !~ '^[0-9A-HJKMNP-TV-Z]{26}$' THEN
    RETURN;
  END IF;
  -- Transaction-local: the owner policy above admits exactly this code.
  PERFORM set_config('shortlinks.pay_code', p_code, true);
  RETURN QUERY SELECT l.tenant_id, l.id, l.order_id, l.amount_minor, l.expires_at
    FROM shortlinks.pay_links l WHERE l.code = p_code;
END $$;

-- Least privilege: default privileges would give wb_app and wb_worker DML. wb_app inserts (no RETURNING) and reads
-- through the function; wb_worker has no use for the table.
REVOKE ALL ON shortlinks.pay_links FROM wb_app, wb_worker;
GRANT INSERT ON shortlinks.pay_links TO wb_app;
REVOKE ALL ON FUNCTION shortlinks.pay_link_by_code(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shortlinks.pay_link_by_code(text) TO wb_app;
