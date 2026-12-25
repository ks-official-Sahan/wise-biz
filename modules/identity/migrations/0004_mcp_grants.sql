-- Connected MCP clients (docs/adr/0049): the API lists and revokes a grant inside its own tenant transaction, so the
-- audit row and outbox event commit with the delete. wb_app still has no table privilege here: only these two
-- SECURITY DEFINER functions, in their own schema: no runtime role may hold anything on `identity` itself. Both take the business from app.tenant_id, never from an argument; an empty or unset
-- setting matches nothing.
-- client names are chosen at open registration, so they are cut to 200 characters: an oversized one must not make
-- the audit row (64 KiB per field) fail and leave the grant unrevocable.
-- p_owner limits them to one person's grants, NULL means every grant of the business.
CREATE INDEX oauth_consents_reference_idx ON identity.oauth_consents (reference_id, id);

CREATE SCHEMA identity_api AUTHORIZATION wb_migrator;

CREATE FUNCTION identity_api.list_mcp_grants(p_owner uuid, p_after uuid, p_limit int)
RETURNS TABLE (grant_id uuid, client_name text, client_id text, user_id uuid, user_name text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.id, left(k.name, 200), c.client_id, c.user_id, u.name, c.created_at
    FROM identity.oauth_consents c
    JOIN identity.oauth_clients k ON k.client_id = c.client_id
    JOIN identity.users u ON u.id = c.user_id
   WHERE c.reference_id = nullif(current_setting('app.tenant_id', true), '')
     AND (p_owner IS NULL OR c.user_id = p_owner)
     AND (p_after IS NULL OR c.id < p_after)
   ORDER BY c.id DESC
   LIMIT p_limit
$$;

-- No row back: no such grant in this business for this owner (the caller cannot tell which).
CREATE FUNCTION identity_api.revoke_mcp_grant(p_grant uuid, p_owner uuid)
RETURNS TABLE (client_name text, client_id text, user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  g record;
BEGIN
  SELECT c.client_id, c.user_id, c.reference_id, k.name INTO g
    FROM identity.oauth_consents c
    JOIN identity.oauth_clients k ON k.client_id = c.client_id
   WHERE c.id = p_grant
     AND c.reference_id = nullif(current_setting('app.tenant_id', true), '')
     AND (p_owner IS NULL OR c.user_id = p_owner)
     FOR UPDATE OF c;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  DELETE FROM identity.oauth_consents c
   WHERE c.user_id = g.user_id AND c.client_id = g.client_id AND c.reference_id = g.reference_id;
  DELETE FROM identity.oauth_refresh_tokens r
   WHERE r.user_id = g.user_id AND r.client_id = g.client_id AND r.reference_id = g.reference_id;
  DELETE FROM identity.oauth_access_tokens a
   WHERE a.user_id = g.user_id AND a.client_id = g.client_id AND a.reference_id = g.reference_id;
  RETURN QUERY SELECT left(g.name, 200), g.client_id, g.user_id;
END
$$;

REVOKE ALL ON FUNCTION identity_api.list_mcp_grants(uuid, uuid, int), identity_api.revoke_mcp_grant(uuid, uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_api TO wb_app;
GRANT EXECUTE ON FUNCTION identity_api.list_mcp_grants(uuid, uuid, int), identity_api.revoke_mcp_grant(uuid, uuid) TO wb_app;
