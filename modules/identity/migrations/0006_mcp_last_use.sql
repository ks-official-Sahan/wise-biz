-- "Last use" of a connected client (docs/adr/0049): the newest refresh token of the grant, written when the client
-- exchanges its code and on every refresh. Access tokens are JWTs and are never stored, so this is accurate to one
-- access-token lifetime (10 minutes). NULL: the client holds no refresh token.
-- The index answers the max() with one backward index-only probe per listed grant, inside the list query.
CREATE INDEX oauth_refresh_tokens_grant_idx ON identity.oauth_refresh_tokens (user_id, client_id, reference_id, created_at);

-- A new output column needs DROP + CREATE, which also drops the privileges: they are granted again below.
DROP FUNCTION identity_api.list_mcp_grants(uuid, uuid, int);

CREATE FUNCTION identity_api.list_mcp_grants(p_owner uuid, p_after uuid, p_limit int)
RETURNS TABLE (grant_id uuid, client_name text, client_id text, user_id uuid, user_name text, created_at timestamptz,
               last_used_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.id, left(k.name, 200), c.client_id, c.user_id, u.name, c.created_at,
         (SELECT max(r.created_at)
            FROM identity.oauth_refresh_tokens r
           WHERE r.user_id = c.user_id AND r.client_id = c.client_id AND r.reference_id = c.reference_id)
    FROM identity.oauth_consents c
    JOIN identity.oauth_clients k ON k.client_id = c.client_id
    JOIN identity.users u ON u.id = c.user_id
   WHERE c.reference_id = nullif(current_setting('app.tenant_id', true), '')
     AND (p_owner IS NULL OR c.user_id = p_owner)
     AND (p_after IS NULL OR c.id < p_after)
   ORDER BY c.id DESC
   LIMIT p_limit
$$;

REVOKE ALL ON FUNCTION identity_api.list_mcp_grants(uuid, uuid, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity_api.list_mcp_grants(uuid, uuid, int) TO wb_app;
