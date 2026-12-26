-- When a session was opened by a passkey with user verification (docs/adr/0055). One row per such session, written only
-- by the passkey sign-in; platform-staff OAuth requires a row younger than 60 minutes by the database clock.
--
-- GLOBAL schema like the rest of identity: no tenant_id column and no RLS.
CREATE TABLE identity.passkey_verifications (
  session_id uuid PRIMARY KEY REFERENCES identity.sessions (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES identity.users (id) ON DELETE CASCADE,
  verified_at timestamptz NOT NULL DEFAULT now()
);
-- Serves the user_id cascade; reads go through the primary key.
CREATE INDEX passkey_verifications_user_id_idx ON identity.passkey_verifications (user_id);

REVOKE ALL ON identity.passkey_verifications FROM PUBLIC, wb_app, wb_worker, wb_chainer;
GRANT SELECT, INSERT ON identity.passkey_verifications TO wb_identity;
