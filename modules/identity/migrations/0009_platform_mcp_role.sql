-- identity 0009: the platform MCP server's sign-in check (docs/adr/0056). wb_platform_mcp holds nothing on the identity
-- schema: this SECURITY DEFINER function is its only way in. The role must exist before this runs.
--
-- The body is PLATFORM_GRANT_SQL (src/platform-grants.ts) with parameter names; a test compares the two. A later change
-- to those conditions needs a new migration that replaces the function.
CREATE FUNCTION identity_api.find_platform_grant(p_user uuid, p_client text, p_sid uuid)
RETURNS TABLE (client_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
select k.name as "clientName"
   from identity.oauth_consents c
   join identity.oauth_clients k on k.client_id = c.client_id
   join identity.sessions s on s.id = p_sid and s.user_id = c.user_id
   join identity.passkey_verifications p on p.session_id = s.id and p.user_id = c.user_id
  where c.user_id = p_user and c.client_id = p_client and c.reference_id = 'platform'
    and k.disabled is not true and s.expires_at > now() and p.verified_at > now() - interval '60 minutes'
  limit 1
$$;

REVOKE ALL ON FUNCTION identity_api.find_platform_grant(uuid, text, uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_api TO wb_platform_mcp, wb_identity;
-- wb_identity reads all of these tables already.
GRANT EXECUTE ON FUNCTION identity_api.find_platform_grant(uuid, text, uuid) TO wb_platform_mcp, wb_identity;
