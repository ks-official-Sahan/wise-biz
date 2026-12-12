-- payments: settlement reconciliation (P2-08d, ADR 0032).
--
-- Decisions:
--   * The gateway account is platform-wide: one settlement report holds every tenant's lines. The worker routes lines
--     to tenants by (provider, provider_ref) through payments.tenants_for_refs (SECURITY DEFINER, set-based, bounded
--     input, same shape as intent_for_ref). Lines whose ref no intent holds (orphans) are never stored.
--   * settlement_lines are append-only evidence; UNIQUE (provider, line_id) makes a re-import a no-op.
--   * intents.settled_minor is a projection (sum of the intent's capture lines). captured_at is set by the webhook
--     wherever captured_minor becomes > 0. No backfill: the module is pre-launch.
--   * recon_issues is one row per (tenant, kind, subject), so re-runs never duplicate. Money is never changed by
--     reconciliation; only a pending refund the gateway really performed is finished as succeeded.
--   * Least privilege: wb_worker writes only the columns reconciliation changes. The cross-tenant discovery scan is
--     payments.tenants_to_settle (SECURITY DEFINER, tenant ids only, backed by partial indexes); wb_worker gets no
--     cross-tenant row policy, so no card or auth columns leak. All writes run in a tenant tx (RLS).
--   * wb_app reads lines and may only resolve issues (status, note, resolved_by, resolved_at, version). Its table-wide
--     UPDATE on intents and refunds (0001) narrows to the columns the API writes, so it can never touch the
--     settlement projections (settled_minor, settled_at).
--   * SECURITY DEFINER functions resolve pg_catalog first (search_path = pg_catalog, payments, pg_temp).
ALTER TABLE payments.intents ADD COLUMN captured_at timestamptz;
ALTER TABLE payments.intents ADD COLUMN settled_minor bigint NOT NULL DEFAULT 0 CHECK (settled_minor >= 0);
ALTER TABLE payments.refunds ADD COLUMN settled_at timestamptz;

-- Day report and missing-capture pass (per tenant, by capture time).
CREATE INDEX intents_captured_idx ON payments.intents (tenant_id, captured_at) WHERE captured_at IS NOT NULL;
-- Cross-tenant discovery of captures the gateway has not settled.
CREATE INDEX intents_unsettled_idx ON payments.intents (captured_at) WHERE captured_at IS NOT NULL AND settled_minor = 0;
-- Cross-tenant discovery of succeeded refunds with no settlement line.
CREATE INDEX refunds_unsettled_idx ON payments.refunds (updated_at) WHERE state = 'succeeded' AND settled_at IS NULL;

CREATE TABLE payments.settlement_lines (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9_-]{1,32}$'),
  line_id text NOT NULL CHECK (length(line_id) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('capture', 'refund')),
  provider_ref text NOT NULL CHECK (length(provider_ref) BETWEEN 1 AND 200),
  refund_ref text CHECK (refund_ref IS NULL OR length(refund_ref) <= 200),
  reference text NOT NULL CHECK (length(reference) <= 200),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  settled_at timestamptz NOT NULL,
  intent_id uuid NOT NULL,
  refund_id uuid,
  imported_at timestamptz NOT NULL,
  CONSTRAINT settlement_lines_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT settlement_lines_line_key UNIQUE (provider, line_id)
);
CREATE INDEX settlement_lines_intent_idx ON payments.settlement_lines (tenant_id, intent_id);
CREATE INDEX settlement_lines_settled_idx ON payments.settlement_lines (tenant_id, settled_at);

CREATE TABLE payments.recon_issues (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('missing_capture', 'missing_refund', 'unexpected_capture', 'unexpected_refund',
    'amount_mismatch', 'refund_state_mismatch')),
  -- Intent id, refund id, or settlement line id (unexpected_refund).
  subject_id uuid NOT NULL,
  intent_id uuid,
  expected_minor bigint,
  settled_minor bigint,
  currency char(3) CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  note text CHECK (note IS NULL OR length(note) <= 500),
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT recon_issues_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT recon_issues_subject_key UNIQUE (tenant_id, kind, subject_id)
);
CREATE INDEX recon_issues_list_idx ON payments.recon_issues (tenant_id, status, id);
CREATE INDEX recon_issues_intent_idx ON payments.recon_issues (tenant_id, intent_id) WHERE intent_id IS NOT NULL;

-- RLS: exact output of rlsSql() from @wise-biz/db.
ALTER TABLE "payments"."settlement_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payments"."settlement_lines" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "payments"."settlement_lines" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "payments"."recon_issues" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payments"."recon_issues" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "payments"."recon_issues" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Owner-only read path for tenants_for_refs: refs come from a tx-local setting (unit separator, chr(31)).
-- Not reachable by wb_app, wb_worker or PUBLIC (the policy names none of them).
CREATE POLICY refs_lookup ON "payments"."intents" FOR SELECT TO wb_migrator
  USING ("provider" = nullif(current_setting('payments.refs_provider', true), '')
     AND "provider_ref" = ANY (string_to_array(nullif(current_setting('payments.refs', true), ''), chr(31))));

-- Settlement routing: the tenant of each known gateway reference. Unknown refs are simply absent (orphans).
CREATE FUNCTION payments.tenants_for_refs(p_provider text, p_refs text[]) RETURNS TABLE(provider_ref text, tenant_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments, pg_temp AS $$
BEGIN
  IF p_provider IS NULL OR p_refs IS NULL OR length(p_provider) > 32 OR cardinality(p_refs) > 1000
     OR cardinality(p_refs) = 0
     OR EXISTS (SELECT 1 FROM unnest(p_refs) r WHERE r IS NULL OR length(r) > 200 OR position(chr(31) IN r) > 0) THEN
    RETURN;
  END IF;
  PERFORM set_config('payments.refs_provider', p_provider, true);
  PERFORM set_config('payments.refs', array_to_string(p_refs, chr(31)), true);
  RETURN QUERY
    SELECT i.provider_ref, i.tenant_id FROM payments.intents i
     WHERE i.provider = p_provider AND i.provider_ref = ANY (p_refs);
END $$;

REVOKE ALL ON payments.settlement_lines, payments.recon_issues FROM wb_app, wb_worker;
GRANT SELECT ON payments.settlement_lines TO wb_app;
GRANT SELECT, UPDATE (status, note, resolved_by, resolved_at, updated_at, version) ON payments.recon_issues TO wb_app;
REVOKE ALL ON FUNCTION payments.tenants_for_refs(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.tenants_for_refs(text, text[]) TO wb_worker;

GRANT SELECT, INSERT ON payments.settlement_lines TO wb_worker;
GRANT SELECT, INSERT, UPDATE (status, note, resolved_at, updated_at, version, expected_minor, settled_minor)
  ON payments.recon_issues TO wb_worker;
GRANT UPDATE (settled_minor) ON payments.intents TO wb_worker;
GRANT UPDATE (settled_at) ON payments.refunds TO wb_worker;

-- Settlement discovery: tenants with a capture or a succeeded refund in [p_from, p_to) not yet settled. Returns tenant
-- ids only. Owner-only read path, gated by a tx-local flag the function sets and clears.
CREATE POLICY settle_scan ON payments.intents FOR SELECT TO wb_migrator
  USING (current_setting('payments.settle_scan', true) = 'on' AND captured_at IS NOT NULL AND settled_minor = 0);
CREATE POLICY settle_scan ON payments.refunds FOR SELECT TO wb_migrator
  USING (current_setting('payments.settle_scan', true) = 'on' AND state = 'succeeded' AND settled_at IS NULL);

-- Index: intents_unsettled_idx, refunds_unsettled_idx (partial). The range is capped at two days.
CREATE FUNCTION payments.tenants_to_settle(p_provider text, p_from timestamptz, p_to timestamptz) RETURNS SETOF uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, payments, pg_temp AS $$
BEGIN
  IF p_provider IS NULL OR p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '2 days' THEN
    RETURN;
  END IF;
  PERFORM set_config('payments.settle_scan', 'on', true);
  RETURN QUERY
    SELECT i.tenant_id FROM payments.intents i
     WHERE i.captured_at >= p_from AND i.captured_at < p_to AND i.settled_minor = 0 AND i.provider = p_provider
    UNION
    SELECT r.tenant_id FROM payments.refunds r
     WHERE r.state = 'succeeded' AND r.settled_at IS NULL AND r.updated_at >= p_from AND r.updated_at < p_to;
  PERFORM set_config('payments.settle_scan', '', true);
END $$;
REVOKE ALL ON FUNCTION payments.tenants_to_settle(text, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.tenants_to_settle(text, timestamptz, timestamptz) TO wb_worker;

-- 0001's definer resolved payments before pg_catalog.
ALTER FUNCTION payments.intent_for_ref(text, text) SET search_path = pg_catalog, payments, pg_temp;

-- wb_app: column UPDATE only (FOR UPDATE row locks need just one updatable column). No UPDATE on refunds: only the
-- worker finishes them.
REVOKE UPDATE ON payments.intents, payments.refunds FROM wb_app;
GRANT UPDATE (state, failure_code, captured_minor, refunded_minor, captured_at, card_brand, card_last4, auth_code,
  provider_ref, redirect_url, qr_payload, version, updated_at) ON payments.intents TO wb_app;
