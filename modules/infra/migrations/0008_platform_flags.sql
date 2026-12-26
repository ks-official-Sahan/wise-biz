-- infra 0008: platform flags. The first is the kill switch for snapshotted platform writes and dead-letter replays.
--   * One row per flag under the nil-UUID platform scope. wb_platform reads and updates; no runtime role inserts or
--     deletes. A new flag is seeded by a migration.
--   * Writers ask infra.platform_writes_enabled(), which holds a FOR SHARE row lock until their transaction ends, so a
--     flip waits for in-flight writes. SECURITY DEFINER because FOR SHARE needs UPDATE, which callers must not have.
SET LOCAL lock_timeout = '5s';

CREATE TABLE infra.platform_flags (
  tenant_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'
    CHECK (tenant_id = '00000000-0000-0000-0000-000000000000'),
  key text NOT NULL CHECK (btrim(key) <> '' AND length(key) <= 100),
  enabled boolean NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_flags_pkey PRIMARY KEY (tenant_id, key)
);
INSERT INTO infra.platform_flags (key, enabled) VALUES ('platform_writes', true);

ALTER TABLE infra.platform_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE infra.platform_flags FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON infra.platform_flags
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- The function runs as the owner, in whatever scope the caller has. FOR SHARE also checks the UPDATE side.
CREATE POLICY flags_owner ON infra.platform_flags TO wb_migrator USING (true) WITH CHECK (true);

-- Default privileges hand wb_app DML on new tables: revoke, then grant back exactly what is needed.
REVOKE ALL ON infra.platform_flags FROM PUBLIC, wb_app, wb_worker, wb_chainer, wb_store_mcp;
GRANT SELECT ON infra.platform_flags TO wb_platform;
GRANT UPDATE (enabled, updated_by, updated_at) ON infra.platform_flags TO wb_platform;

-- A missing row counts as off. VOLATILE: a locking read is not allowed in a STABLE function.
CREATE FUNCTION infra.platform_writes_enabled() RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((
    SELECT enabled FROM infra.platform_flags
     WHERE tenant_id = '00000000-0000-0000-0000-000000000000' AND key = 'platform_writes'
       FOR SHARE), false)
$$;
REVOKE ALL ON FUNCTION infra.platform_writes_enabled() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION infra.platform_writes_enabled() TO wb_platform, wb_worker;
