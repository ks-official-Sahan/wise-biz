-- billing 0002: put every tenant that exists today on Growth, with a 90-day manual grant for whatever Growth lacks
-- (every other feature enabled, every limit unlimited), so no existing tenant loses a feature on the day the
-- entitlement check ships (#24, issue 21 decision "no feature lost"). Ends_at is 90 days after this migration runs.
--
-- DECISION: this reads tenancy.tenants, which is another module's table. A one-off migration is the only place that
-- needs the tenant list; billing must run after tenancy (modules/registry.json order). Same transient pattern as
-- tenancy 0011-0018: wb_migrator is NOBYPASSRLS, so a SELECT-only policy exposes tenant ids for this transaction and is
-- dropped before commit. Writes happen one tenant at a time with app.tenant_id set (WITH CHECK still applies).
--
-- Idempotent: a tenant that already has a subscription is skipped, so a re-run neither duplicates grants nor extends
-- the 90 days. The key list below is frozen on purpose (the keys of @wise-biz/entitlements at the time of writing).
CREATE POLICY backfill_tenant_ids ON tenancy.tenants FOR SELECT TO wb_migrator USING (true);

DO $$
DECLARE
  ids uuid[];
  tid uuid;
  growth uuid := '01a27a53-b485-7363-8b2b-f12dcf61b0ec';
BEGIN
  SELECT coalesce(array_agg(tenant_id ORDER BY tenant_id), '{}') INTO ids FROM tenancy.tenants;
  FOREACH tid IN ARRAY ids LOOP
    PERFORM set_config('app.tenant_id', tid::text, true);
    CONTINUE WHEN EXISTS (SELECT 1 FROM billing.subscriptions WHERE tenant_id = tid);
    INSERT INTO billing.subscriptions (tenant_id, id, plan_id, status) VALUES (tid, uuidv7(), growth, 'active');
    INSERT INTO billing.entitlement_grants (tenant_id, id, key, enabled, limit_value, unlimited, source, reason, starts_at, ends_at)
    SELECT tid, uuidv7(), k.key, true, NULL, k.is_limit, 'manual',
           'P2-09 backfill: keep every feature for 90 days', now(), now() + interval '90 days'
    FROM (VALUES
      ('branches.max', true),
      ('terminals.max', true),
      ('users.max', true),
      ('inventory.batches', false),
      ('inventory.transfers', false),
      ('loyalty', false),
      ('storefront', false),
      ('analytics.advanced', false),
      ('insights.ai', false),
      ('mcp.store', false),
      ('integrations.accounting', false),
      ('api.public', false),
      ('sso', false),
      ('exports.max_rows', true),
      ('branding.custom_fonts', false)
    ) AS k(key, is_limit)
    WHERE NOT EXISTS (
      SELECT 1 FROM billing.plan_features pf
      WHERE pf.plan_id = growth AND pf.key = k.key AND pf.enabled AND NOT k.is_limit);
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;

DROP POLICY backfill_tenant_ids ON tenancy.tenants;
