-- billing 0007: platform invoices (P2-09 #31, ADR 0039).
--   * invoices: one per subscription period, tenant rows under RLS. `number` is platform-wide and gapless.
--   * invoice_counter: ONE platform row. Only billing.next_invoice_number() (SECURITY DEFINER) touches it: the UPDATE
--     takes the row lock, held to the end of the issuing tx, so concurrent issuers queue and a rollback gives the
--     number back (no gap). wb_app has no grant on the table.
--   * invoice_for_ref(): the pay-link webhook has no session; it finds the tenant from the gateway reference
--     (the payments.intent_for_ref pattern), then writes in a normal tenant tx.
--   * settings: vat_rate_bps (platform VAT, basis points; 1800 = 18%).
CREATE TABLE billing.invoice_counter (
  tenant_id uuid,
  id integer PRIMARY KEY CHECK (id = 1),
  last_number bigint NOT NULL CHECK (last_number >= 0),
  CONSTRAINT invoice_counter_platform_ck CHECK (tenant_id IS NULL)
);
INSERT INTO billing.invoice_counter (id, last_number) VALUES (1, 0);
ALTER TABLE billing.invoice_counter ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.invoice_counter FORCE ROW LEVEL SECURITY;
-- Tenant-keyed so the RLS audit holds; tenant_id is always NULL here, so it never matches a tenant (wb_app sees nothing).
CREATE POLICY tenant_isolation ON billing.invoice_counter
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY counter_owner ON billing.invoice_counter TO wb_migrator USING (true) WITH CHECK (true);

CREATE FUNCTION billing.next_invoice_number() RETURNS bigint
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, billing, pg_temp AS $$
  UPDATE billing.invoice_counter SET last_number = last_number + 1 WHERE id = 1 RETURNING last_number
$$;
REVOKE ALL ON FUNCTION billing.next_invoice_number() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.next_invoice_number() TO wb_app;

-- settings is FORCE RLS (0005): lift it for this one seed insert, then restore.
ALTER TABLE billing.settings NO FORCE ROW LEVEL SECURITY;
INSERT INTO billing.settings (key, value) VALUES ('vat_rate_bps', 1800);
ALTER TABLE billing.settings FORCE ROW LEVEL SECURITY;

CREATE TABLE billing.invoices (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  number bigint NOT NULL CHECK (number >= 1),
  plan_code text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor >= 0),
  vat_rate_bps integer NOT NULL CHECK (vat_rate_bps >= 0),
  vat_minor bigint NOT NULL CHECK (vat_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor = subtotal_minor + vat_minor),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid')),
  issued_at timestamptz NOT NULL,
  due_at timestamptz NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL CHECK (period_end > period_start),
  paid_at timestamptz,
  paid_via text CHECK (paid_via IN ('pay_link', 'bank_transfer')),
  paid_ref text,
  provider text,
  provider_ref text,
  pay_url text,
  CONSTRAINT invoices_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT invoices_paid_ck CHECK ((status = 'paid') = (paid_at IS NOT NULL AND paid_via IS NOT NULL))
);
-- The gapless number is unique platform-wide (the counter guarantees it; this index proves it).
CREATE UNIQUE INDEX invoices_number_uq ON billing.invoices (number);
-- Keyset list for one tenant, newest first; the open-invoice scan for payment_due_at recompute.
CREATE INDEX invoices_tenant_number_idx ON billing.invoices (tenant_id, number DESC);
CREATE INDEX invoices_open_idx ON billing.invoices (tenant_id, due_at) WHERE status = 'open';
CREATE UNIQUE INDEX invoices_ref_uq ON billing.invoices (provider, provider_ref) WHERE provider_ref IS NOT NULL;

ALTER TABLE billing.invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.invoices
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON billing.invoices TO wb_app;
GRANT UPDATE (status, paid_at, paid_via, paid_ref, provider, provider_ref, pay_url) ON billing.invoices TO wb_app;

-- Payment restores the subscription through the same columns the lifecycle job writes.
GRANT UPDATE (status, status_since, payment_due_at, suspension_notice_sent_at) ON billing.subscriptions TO wb_app;

CREATE POLICY ref_lookup ON billing.invoices FOR SELECT TO wb_migrator
  USING (provider = nullif(current_setting('billing.ref_provider', true), '')
     AND provider_ref = nullif(current_setting('billing.ref', true), ''));
CREATE FUNCTION billing.invoice_for_ref(p_provider text, p_ref text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing, pg_temp AS $$
DECLARE t uuid;
BEGIN
  PERFORM set_config('billing.ref_provider', p_provider, true);
  PERFORM set_config('billing.ref', p_ref, true);
  SELECT tenant_id INTO t FROM billing.invoices WHERE provider = p_provider AND provider_ref = p_ref;
  PERFORM set_config('billing.ref_provider', '', true);
  PERFORM set_config('billing.ref', '', true);
  RETURN t;
END $$;
REVOKE ALL ON FUNCTION billing.invoice_for_ref(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.invoice_for_ref(text, text) TO wb_app;
