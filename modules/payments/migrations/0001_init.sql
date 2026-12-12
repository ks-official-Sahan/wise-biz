-- payments: online payment intents, signed-webhook dedupe, refunds (P2-08a, ADR 0032).
--
-- Decisions:
--   * Every table: tenant_id, UUIDv7 id, PK (tenant_id, id), exact rlsSql() RLS.
--   * payments.events is append-only: wb_app (and wb_worker) get INSERT + SELECT, never UPDATE/DELETE.
--   * The public webhook has no tenant. payments.intent_for_ref (SECURITY DEFINER, owner wb_migrator) maps
--     (provider, provider_ref) to a tenant id and nothing else; same shape as storefront.tenant_by_host.
--   * intents.refunded_minor is a reservation projection that changes only under the intent's row lock.
--     captured_minor may exceed amount_minor only on an amount mismatch (the gateway took more than we asked), so
--     the CHECK holds refunded <= captured, not captured <= amount.
--   * No raw gateway payload and no card number is stored: events.detail carries allow-listed keys only.
CREATE SCHEMA payments AUTHORIZATION wb_migrator;
GRANT USAGE ON SCHEMA payments TO wb_app, wb_worker;

CREATE TABLE payments.intents (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  order_id uuid,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  method text NOT NULL CHECK (method IN ('card_online', 'qr')),
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9_-]{1,32}$'),
  provider_ref text CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  state text NOT NULL DEFAULT 'created' CHECK (state IN ('created', 'pending', 'succeeded', 'failed', 'canceled')),
  captured_minor bigint NOT NULL DEFAULT 0 CHECK (captured_minor >= 0),
  refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  redirect_url text,
  qr_payload text,
  card_brand text,
  card_last4 text CHECK (card_last4 IS NULL OR card_last4 ~ '^[0-9]{4}$'),
  auth_code text,
  failure_code text,
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT intents_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT intents_refund_bound CHECK (refunded_minor <= captured_minor),
  CONSTRAINT intents_provider_ref_key UNIQUE (provider, provider_ref)
);
-- Expiry sweep (worker, cross-tenant): only open intents, by deadline.
CREATE INDEX intents_expiry_idx ON payments.intents (expires_at) WHERE state IN ('created', 'pending');
-- Intents of an order; id last so keyset pages need no sort.
CREATE INDEX intents_order_idx ON payments.intents (tenant_id, order_id, id) WHERE order_id IS NOT NULL;

CREATE TABLE payments.events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  intent_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('created', 'pending', 'succeeded', 'failed', 'canceled', 'late_capture',
    'mismatch', 'refund_requested', 'refund_succeeded', 'refund_failed')),
  amount_minor bigint,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL,
  CONSTRAINT events_pkey PRIMARY KEY (tenant_id, id)
);
CREATE INDEX events_intent_idx ON payments.events (tenant_id, intent_id, at);

CREATE TABLE payments.refunds (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  intent_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  -- The currency the gateway captured in (differs from the intent's only on a mismatch refund).
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reason text NOT NULL CHECK (reason IN ('manual', 'late_capture', 'mismatch', 'order_closed')),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'succeeded', 'failed')),
  refund_ref text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT refunds_pkey PRIMARY KEY (tenant_id, id)
);
-- Refund worker scan (cross-tenant), oldest first.
CREATE INDEX refunds_pending_idx ON payments.refunds (created_at) WHERE state = 'pending';
CREATE INDEX refunds_intent_idx ON payments.refunds (tenant_id, intent_id);

-- Webhook dedupe: the gateway's event id, per provider. Written in the same tx as the state change.
CREATE TABLE payments.gateway_events (
  provider text NOT NULL,
  event_id text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  tenant_id uuid NOT NULL,
  received_at timestamptz NOT NULL,
  CONSTRAINT gateway_events_pkey PRIMARY KEY (provider, event_id)
);

-- RLS: exact output of rlsSql() from @wise-biz/db.
ALTER TABLE "payments"."intents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payments"."intents" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "payments"."intents" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "payments"."events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payments"."events" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "payments"."events" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "payments"."refunds" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payments"."refunds" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "payments"."refunds" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "payments"."gateway_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payments"."gateway_events" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "payments"."gateway_events" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Owner-only read path for intent_for_ref. Not reachable by wb_app or PUBLIC (the policy names neither).
CREATE POLICY ref_lookup ON "payments"."intents" FOR SELECT TO wb_migrator
  USING ("provider" = nullif(current_setting('payments.ref_provider', true), '')
     AND "provider_ref" = nullif(current_setting('payments.ref', true), ''));

-- Webhook tenant lookup: returns the tenant id of the intent with this gateway reference, or NULL.
CREATE FUNCTION payments.intent_for_ref(p_provider text, p_ref text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = payments, pg_catalog, pg_temp AS $$
DECLARE
  t uuid;
BEGIN
  IF p_provider IS NULL OR p_ref IS NULL OR length(p_provider) > 32 OR length(p_ref) > 200 THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('payments.ref_provider', p_provider, true);
  PERFORM set_config('payments.ref', p_ref, true);
  SELECT tenant_id INTO t FROM payments.intents WHERE provider = p_provider AND provider_ref = p_ref;
  RETURN t;
END $$;

-- Least privilege. The API owns its tenant's rows (RLS); events and dedupe rows are never updated or deleted.
REVOKE ALL ON payments.intents, payments.events, payments.refunds, payments.gateway_events FROM wb_app, wb_worker;
GRANT SELECT, INSERT, UPDATE ON payments.intents, payments.refunds TO wb_app;
GRANT SELECT, INSERT ON payments.events, payments.gateway_events TO wb_app;
REVOKE ALL ON FUNCTION payments.intent_for_ref(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.intent_for_ref(text, text) TO wb_app;

-- Worker sweeps (expiry, refunds) find work across tenants with SELECT only; writes run tenant-scoped (RLS) and
-- touch only the columns the jobs change.
CREATE POLICY worker_sweep_read ON payments.intents FOR SELECT TO wb_worker USING (state IN ('created', 'pending'));
CREATE POLICY worker_sweep_read ON payments.refunds FOR SELECT TO wb_worker USING (state = 'pending');
GRANT SELECT ON payments.intents, payments.refunds TO wb_worker;
GRANT UPDATE (state, failure_code, refunded_minor, version, updated_at) ON payments.intents TO wb_worker;
GRANT UPDATE (state, refund_ref, attempts, updated_at) ON payments.refunds TO wb_worker;
GRANT INSERT ON payments.events TO wb_worker;
