-- A one-time permit for a platform admin to enrol a passkey without a recent passkey sign-in: the first one, or
-- replacing a lost one (docs/adr/0055). Created only by scripts/passkey-permit.mts (migrator role); the identity role
-- reads it and deletes it in the transaction that stores the passkey.
--
-- GLOBAL schema like the rest of identity: no tenant_id column and no RLS.
CREATE TABLE identity.passkey_permits (
  user_id uuid PRIMARY KEY REFERENCES identity.users (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Default privileges hand out DML on new tables: revoke, then grant back exactly what is needed.
REVOKE ALL ON identity.passkey_permits FROM PUBLIC, wb_app, wb_worker, wb_chainer, wb_identity;
GRANT SELECT, DELETE ON identity.passkey_permits TO wb_identity;
