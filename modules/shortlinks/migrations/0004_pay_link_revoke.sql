-- shortlinks: staff list and revoke pay links (P2-08e).
--
-- Decisions:
--   * Revoke is a timestamp, never a delete: the audit trail and the order's link history stay readable.
--   * pay_link_by_code skips revoked links, so the public page shows the same "not found" as for an unknown code.
--   * wb_app reads every column except `code`: the code is a bearer secret, shown once when the link is made.
--   * expires_at must come after created_at. Both checks are added NOT VALID here and validated in 0005, a separate
--     transaction, so this file's ACCESS EXCLUSIVE lock does not wait on a scan of existing rows.
--   * A revoked link stays revoked: wb_app may UPDATE the revoke columns, so a trigger, not only the WHERE clause,
--     refuses to un-revoke or re-stamp it.
--   * The order-page index is built CONCURRENTLY in 0006.
ALTER TABLE shortlinks.pay_links ADD COLUMN revoked_at timestamptz, ADD COLUMN revoked_by uuid;
ALTER TABLE shortlinks.pay_links ADD CONSTRAINT pay_links_revoked_check
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)) NOT VALID;
ALTER TABLE shortlinks.pay_links ADD CONSTRAINT pay_links_expiry_check CHECK (expires_at > created_at) NOT VALID;

CREATE FUNCTION shortlinks.pay_links_revoke_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'pay link % is already revoked', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER pay_links_revoke_guard BEFORE UPDATE ON shortlinks.pay_links
  FOR EACH ROW EXECUTE FUNCTION shortlinks.pay_links_revoke_guard();

CREATE OR REPLACE FUNCTION shortlinks.pay_link_by_code(p_code text)
  RETURNS TABLE (tenant_id uuid, id uuid, order_id uuid, amount_minor bigint, expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = shortlinks, pg_catalog, pg_temp AS $$
BEGIN
  IF p_code IS NULL OR p_code !~ '^[0-9A-HJKMNP-TV-Z]{26}$' THEN
    RETURN;
  END IF;
  -- Transaction-local: the owner policy admits exactly this code.
  PERFORM set_config('shortlinks.pay_code', p_code, true);
  RETURN QUERY SELECT l.tenant_id, l.id, l.order_id, l.amount_minor, l.expires_at
    FROM shortlinks.pay_links l WHERE l.code = p_code AND l.revoked_at IS NULL;
END $$;

GRANT SELECT (tenant_id, id, order_id, amount_minor, expires_at, created_by, created_at, revoked_at, revoked_by)
  ON shortlinks.pay_links TO wb_app;
GRANT UPDATE (revoked_at, revoked_by) ON shortlinks.pay_links TO wb_app;
