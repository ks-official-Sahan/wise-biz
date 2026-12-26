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

-- Using a permit is audited in the same transaction, although wb_identity cannot write the audit log: SECURITY DEFINER
-- (owner wb_migrator), pinned search_path. The platform audit scope is set for the insert only, then put back.
CREATE FUNCTION identity.passkey_permit_used() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  caller_scope text := current_setting('app.tenant_id', true);
BEGIN
  PERFORM set_config('app.tenant_id', '00000000-0000-7000-8000-000000000000', true);
  INSERT INTO audit.audit_log (tenant_id, actor_type, actor_id, action, entity, entity_id, request_id)
  VALUES ('00000000-0000-7000-8000-000000000000', 'user', OLD.user_id::text, 'identity.passkey_permit.used',
          'identity.passkey_permit', OLD.user_id::text, uuidv7()::text);
  PERFORM set_config('app.tenant_id', coalesce(caller_scope, ''), true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION identity.passkey_permit_used() FROM PUBLIC;

-- Not for the cascade from identity.users, which runs as the table owner.
CREATE TRIGGER passkey_permit_used AFTER DELETE ON identity.passkey_permits
  FOR EACH ROW WHEN (current_user <> 'wb_migrator') EXECUTE FUNCTION identity.passkey_permit_used();
