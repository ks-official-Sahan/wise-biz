-- identity: tables of Better Auth's jwt() and mcp() (OAuth provider 1.7.12) plugins. See docs/adr/0049.
--
-- GLOBAL schema like the rest of identity: no tenant_id column and no RLS. A grant's tenant is reference_id, written by
-- the plugin, which cannot set the tenant GUC. Only wb_identity may read or write these tables.
-- oauth_client_assertions.id is a digest chosen by the plugin, so it is text rather than uuid.

CREATE TABLE identity.jwks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  public_key text NOT NULL,
  private_key text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NULL,
  alg text NULL,
  crv text NULL
);

CREATE TABLE identity.oauth_clients (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  client_id text NOT NULL UNIQUE,
  client_secret text NULL,
  client_discovery_id text NULL,
  disabled boolean NULL,
  skip_consent boolean NULL,
  enable_end_session boolean NULL,
  subject_type text NULL,
  scopes text[] NULL,
  client_credentials_scopes text[] NULL,
  user_id uuid NULL REFERENCES identity.users (id) ON DELETE CASCADE,
  created_at timestamptz NULL,
  updated_at timestamptz NULL,
  name text NULL,
  uri text NULL,
  icon text NULL,
  contacts text[] NULL,
  tos text NULL,
  policy text NULL,
  software_id text NULL,
  software_version text NULL,
  software_statement text NULL,
  redirect_uris text[] NOT NULL,
  post_logout_redirect_uris text[] NULL,
  backchannel_logout_uri text NULL,
  backchannel_logout_session_required boolean NULL,
  token_endpoint_auth_method text NULL,
  application_type text NULL,
  jwks text NULL,
  jwks_uri text NULL,
  grant_types text[] NULL,
  response_types text[] NULL,
  require_pkce boolean NULL,
  dpop_bound_access_tokens boolean NULL,
  reference_id text NULL,
  metadata jsonb NULL
);
CREATE INDEX oauth_clients_user_id_idx ON identity.oauth_clients (user_id);

CREATE TABLE identity.oauth_resources (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  identifier text NOT NULL UNIQUE,
  name text NOT NULL,
  access_token_ttl integer NULL,
  refresh_token_ttl integer NULL,
  signing_algorithm text NULL,
  signing_key_id text NULL,
  allowed_scopes text[] NULL,
  custom_claims jsonb NULL,
  dpop_bound_access_tokens_required boolean NULL,
  disabled boolean NULL,
  created_at timestamptz NULL,
  updated_at timestamptz NULL,
  policy_version integer NULL,
  metadata jsonb NULL
);

CREATE TABLE identity.oauth_client_resources (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  client_id text NOT NULL REFERENCES identity.oauth_clients (client_id) ON DELETE CASCADE,
  resource_id text NOT NULL REFERENCES identity.oauth_resources (identifier) ON DELETE CASCADE,
  metadata jsonb NULL,
  created_at timestamptz NULL
);
CREATE INDEX oauth_client_resources_client_id_idx ON identity.oauth_client_resources (client_id);
CREATE INDEX oauth_client_resources_resource_id_idx ON identity.oauth_client_resources (resource_id);
CREATE UNIQUE INDEX oauth_client_resources_pair_idx ON identity.oauth_client_resources (client_id, resource_id);

CREATE TABLE identity.oauth_refresh_tokens (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  token text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES identity.oauth_clients (client_id) ON DELETE CASCADE,
  session_id uuid NULL REFERENCES identity.sessions (id) ON DELETE SET NULL,
  user_id uuid NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
  reference_id text NULL,
  authorization_code_id text NULL,
  resources text[] NULL,
  requested_user_info_claims text[] NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  revoked timestamptz NULL,
  rotated_at timestamptz NULL,
  rotation_replay_response text NULL,
  rotation_replay_expires_at timestamptz NULL,
  auth_time timestamptz NULL,
  confirmation jsonb NULL,
  scopes text[] NOT NULL
);
CREATE INDEX oauth_refresh_tokens_client_id_idx ON identity.oauth_refresh_tokens (client_id);
CREATE INDEX oauth_refresh_tokens_session_id_idx ON identity.oauth_refresh_tokens (session_id);
CREATE INDEX oauth_refresh_tokens_user_id_idx ON identity.oauth_refresh_tokens (user_id);
CREATE INDEX oauth_refresh_tokens_authorization_code_id_idx ON identity.oauth_refresh_tokens (authorization_code_id);

CREATE TABLE identity.oauth_access_tokens (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  token text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES identity.oauth_clients (client_id) ON DELETE CASCADE,
  session_id uuid NULL REFERENCES identity.sessions (id) ON DELETE SET NULL,
  user_id uuid NULL REFERENCES identity.users (id) ON DELETE CASCADE,
  reference_id text NULL,
  authorization_code_id text NULL,
  resources text[] NULL,
  requested_user_info_claims text[] NULL,
  refresh_id uuid NULL REFERENCES identity.oauth_refresh_tokens (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  revoked timestamptz NULL,
  confirmation jsonb NULL,
  scopes text[] NOT NULL
);
CREATE INDEX oauth_access_tokens_client_id_idx ON identity.oauth_access_tokens (client_id);
CREATE INDEX oauth_access_tokens_session_id_idx ON identity.oauth_access_tokens (session_id);
CREATE INDEX oauth_access_tokens_user_id_idx ON identity.oauth_access_tokens (user_id);
CREATE INDEX oauth_access_tokens_authorization_code_id_idx ON identity.oauth_access_tokens (authorization_code_id);
CREATE INDEX oauth_access_tokens_refresh_id_idx ON identity.oauth_access_tokens (refresh_id);

CREATE TABLE identity.oauth_consents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  client_id text NOT NULL REFERENCES identity.oauth_clients (client_id) ON DELETE CASCADE,
  user_id uuid NULL REFERENCES identity.users (id) ON DELETE CASCADE,
  reference_id text NULL,
  resources text[] NULL,
  requested_user_info_claims text[] NULL,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX oauth_consents_client_id_idx ON identity.oauth_consents (client_id);
-- The per-call grant check (createOAuthGrants) and the plugin's consent lookup; also serves the user_id cascade.
CREATE INDEX oauth_consents_grant_idx ON identity.oauth_consents (user_id, client_id, reference_id);

CREATE TABLE identity.oauth_client_assertions (
  id text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

REVOKE ALL ON identity.jwks, identity.oauth_clients, identity.oauth_resources, identity.oauth_client_resources, identity.oauth_refresh_tokens, identity.oauth_access_tokens, identity.oauth_consents, identity.oauth_client_assertions FROM PUBLIC, wb_app, wb_worker, wb_chainer;
GRANT SELECT, INSERT, UPDATE, DELETE ON identity.jwks, identity.oauth_clients, identity.oauth_resources, identity.oauth_client_resources, identity.oauth_refresh_tokens, identity.oauth_access_tokens, identity.oauth_consents, identity.oauth_client_assertions TO wb_identity;
