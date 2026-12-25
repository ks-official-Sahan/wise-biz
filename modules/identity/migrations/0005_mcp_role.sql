-- apps/mcp-store reads one thing from the identity schema: whether a grant exists (createOAuthGrants). Its own role
-- wb_mcp gets exactly the columns of that query, so a compromised MCP server cannot read users, sessions, password
-- hashes or signing keys, and can write nothing (docs/adr/0049).
-- The role is created by provisioning (001-roles-db.sql, infra/neon/provision-roles.sql, provision-neon), not here:
-- wb_migrator cannot create roles. On an existing database create it before migrating.
GRANT USAGE ON SCHEMA identity TO wb_mcp;
GRANT SELECT (user_id, client_id, reference_id) ON identity.oauth_consents TO wb_mcp;
GRANT SELECT (client_id, name, disabled) ON identity.oauth_clients TO wb_mcp;
