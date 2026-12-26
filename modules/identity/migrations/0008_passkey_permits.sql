-- A one-time permit for a platform admin to enrol a passkey without a recent passkey sign-in: the first one, or
-- replacing a lost one (docs/adr/0055). It is for one session: the one whose id the person read to the operator, so
-- nobody else signed in to that account can use it. Created only by scripts/passkey-permit.mts (migrator role); the identity role
-- reads it and deletes it in the transaction that stores the passkey.
--
-- GLOBAL schema like the rest of identity: no tenant_id column and no RLS.
CREATE TABLE identity.passkey_permits (
  user_id uuid PRIMARY KEY REFERENCES identity.users (id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES identity.sessions (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Serves the session_id cascade; reads go through the primary key.
CREATE INDEX passkey_permits_session_id_idx ON identity.passkey_permits (session_id);

-- Default privileges hand out DML on new tables: revoke, then grant back exactly what is needed.
REVOKE ALL ON identity.passkey_permits FROM PUBLIC, wb_app, wb_worker, wb_chainer, wb_identity;
GRANT SELECT, DELETE ON identity.passkey_permits TO wb_identity;

-- Using a permit is audited in the same transaction, although wb_identity cannot write the audit log: SECURITY DEFINER
-- (owner wb_migrator), pinned search_path. The platform audit scope is set for the insert only, then put back.
CREATE FUNCTION identity.passkey_permit_used() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  caller_scope text := current_setting('app.tenant_id', true);
BEGIN
  PERFORM set_config('app.tenant_id', '00000000-0000-7000-8000-000000000000', true);
  INSERT INTO audit.audit_log (tenant_id, actor_type, actor_id, action, entity, entity_id, after, request_id)
  VALUES ('00000000-0000-7000-8000-000000000000', 'user', OLD.user_id::text, 'identity.passkey_permit.used',
          'identity.passkey_permit', OLD.user_id::text,
          jsonb_build_object('sessionId', OLD.session_id), uuidv7()::text);
  PERFORM set_config('app.tenant_id', coalesce(caller_scope, ''), true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION identity.passkey_permit_used() FROM PUBLIC;

-- Not for the cascades from identity.users and identity.sessions, which run as the table owner.
CREATE TRIGGER passkey_permit_used AFTER DELETE ON identity.passkey_permits
  FOR EACH ROW WHEN (current_user <> 'wb_migrator') EXECUTE FUNCTION identity.passkey_permit_used();

-- A platform admin adding a passkey without a permit (after a recent passkey sign-in) is audited too. Called in the
-- transaction that stores the passkey; it records only a passkey that exists, with a session in which its owner signed in
-- with a passkey.
CREATE FUNCTION identity.record_admin_passkey(p_passkey uuid, p_session uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  caller_scope text := current_setting('app.tenant_id', true);
  owner_id uuid;
BEGIN
  SELECT k.user_id INTO STRICT owner_id
    FROM identity.passkeys k
    JOIN identity.passkey_verifications v ON v.session_id = p_session AND v.user_id = k.user_id
   WHERE k.id = p_passkey;
  PERFORM set_config('app.tenant_id', '00000000-0000-7000-8000-000000000000', true);
  INSERT INTO audit.audit_log (tenant_id, actor_type, actor_id, action, entity, entity_id, after, request_id)
  VALUES ('00000000-0000-7000-8000-000000000000', 'user', owner_id::text, 'identity.admin_passkey.added',
          'identity.passkey', p_passkey::text, jsonb_build_object('sessionId', p_session), uuidv7()::text);
  PERFORM set_config('app.tenant_id', coalesce(caller_scope, ''), true);
END $$;
REVOKE ALL ON FUNCTION identity.record_admin_passkey(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.record_admin_passkey(uuid, uuid) TO wb_identity;
