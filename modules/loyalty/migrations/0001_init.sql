-- loyalty: points ledger, account projection, tiers, rewards and redemptions (P2-05b).
--   * The ledger is insert-only (INSERT + SELECT for wb_app and wb_worker). Corrections are new rows. Balance is a
--     projection (accounts) written only by the application's post() in the same statement as the ledger insert; there is
--     no trigger. Replay guard: UNIQUE (tenant, source_type, source_id, entry_kind, source_line).
--   * accounts.balance has no CHECK >= 0: a flagged offline settlement or a reversal after spending may put it in debt.
--   * Unpartitioned ledger (shortcut: fine at per-customer scale; partition and archive before volume).
--   * tenant_id leads every key and index; RLS is forced. No cross-schema foreign keys (customers and sales are other
--     modules); customer_id and sale_id are plain uuid columns.
CREATE SCHEMA loyalty AUTHORIZATION wb_migrator;
GRANT USAGE ON SCHEMA loyalty TO wb_app, wb_worker;

CREATE TABLE loyalty.tiers (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  rank integer NOT NULL CHECK (rank >= 0),
  min_lifetime_points bigint NOT NULL CHECK (min_lifetime_points >= 0),
  multiplier_bps integer NOT NULL CHECK (multiplier_bps > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tiers_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT tiers_rank_uq UNIQUE (tenant_id, rank)
);

CREATE TABLE loyalty.settings (
  tenant_id uuid PRIMARY KEY,
  -- A tenant with no settings row, or enabled = false, earns nothing.
  enabled boolean NOT NULL DEFAULT false,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  earn_minor_per_point integer NOT NULL CHECK (earn_minor_per_point > 0),
  point_value_minor integer NOT NULL CHECK (point_value_minor > 0),
  expiry_months integer CHECK (expiry_months IS NULL OR expiry_months > 0),
  offline_cap_bps integer NOT NULL DEFAULT 5000 CHECK (offline_cap_bps BETWEEN 0 AND 10000),
  -- Money minor units, converted to points with point_value_minor. NULL = no maximum.
  offline_cap_max_minor bigint CHECK (offline_cap_max_minor IS NULL OR offline_cap_max_minor >= 0),
  pending_ttl_minutes integer NOT NULL DEFAULT 1440 CHECK (pending_ttl_minutes > 0),
  -- Expiry job watermark: credits expiring before it were already considered (start of a UTC day).
  expiry_swept_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE loyalty.rewards (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  cost_points bigint NOT NULL CHECK (cost_points > 0),
  value_minor bigint NOT NULL CHECK (value_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rewards_pkey PRIMARY KEY (tenant_id, id)
);

CREATE TABLE loyalty.accounts (
  tenant_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  balance bigint NOT NULL DEFAULT 0,
  -- Sum of earn and reverse_earn rows. Redeem and expire never reduce it. Tier is derived from it.
  lifetime_earned bigint NOT NULL DEFAULT 0,
  tier_id uuid,
  expiry_checked_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounts_pkey PRIMARY KEY (tenant_id, customer_id),
  CONSTRAINT accounts_tier_fk FOREIGN KEY (tenant_id, tier_id) REFERENCES loyalty.tiers (tenant_id, id)
);

CREATE TABLE loyalty.points_ledger (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  entry_kind text NOT NULL CHECK (entry_kind IN ('earn', 'redeem', 'reverse_earn', 'reverse_redeem', 'expire', 'adjust', 'erase')),
  points bigint NOT NULL,
  source_type text NOT NULL CHECK (length(source_type) BETWEEN 1 AND 32),
  source_id uuid NOT NULL,
  source_line integer NOT NULL DEFAULT 0,
  -- From the source event, never now(): a replay of an old sale lands at the sale's time.
  occurred_at timestamptz NOT NULL,
  expires_at timestamptz,
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT points_ledger_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT points_ledger_replay_uq UNIQUE (tenant_id, source_type, source_id, entry_kind, source_line),
  CONSTRAINT points_ledger_sign_chk CHECK (
    CASE entry_kind
      WHEN 'earn' THEN points > 0
      WHEN 'reverse_redeem' THEN points > 0
      WHEN 'redeem' THEN points < 0
      WHEN 'reverse_earn' THEN points < 0
      WHEN 'expire' THEN points < 0
      WHEN 'adjust' THEN points <> 0
      ELSE true -- erase: zeroes the balance, so the sign follows it (0 when the balance is already 0)
    END),
  CONSTRAINT points_ledger_expiry_chk CHECK (expires_at IS NULL OR points > 0)
);
-- Statement history, newest first (keyset on occurred_at, id).
CREATE INDEX points_ledger_customer_idx ON loyalty.points_ledger (tenant_id, customer_id, occurred_at DESC, id DESC);
-- Expiry candidates: credits that can expire.
CREATE INDEX points_ledger_expiry_idx ON loyalty.points_ledger (tenant_id, expires_at, customer_id)
  WHERE points > 0 AND expires_at IS NOT NULL;

-- One row per completed sale (zeros when no customer): the exactly-once gate for earn, and how a later void or return
-- finds the customer without reading sales tables.
CREATE TABLE loyalty.sale_postings (
  tenant_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  customer_id uuid,
  currency text NOT NULL,
  occurred_at timestamptz NOT NULL,
  base_minor bigint NOT NULL CHECK (base_minor >= 0),
  points_earned bigint NOT NULL CHECK (points_earned >= 0),
  redeem_points bigint NOT NULL DEFAULT 0 CHECK (redeem_points >= 0),
  redeem_value_minor bigint NOT NULL DEFAULT 0 CHECK (redeem_value_minor >= 0),
  flags text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sale_postings_pkey PRIMARY KEY (tenant_id, sale_id)
);

CREATE TABLE loyalty.earn_reversals (
  tenant_id uuid NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('void', 'return')),
  source_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  refund_minor bigint NOT NULL CHECK (refund_minor >= 0),
  -- Points taken back by this void or return (>= 0; the ledger row carries the negative).
  points bigint NOT NULL CHECK (points >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT earn_reversals_pkey PRIMARY KEY (tenant_id, source_type, source_id)
);
CREATE INDEX earn_reversals_sale_idx ON loyalty.earn_reversals (tenant_id, sale_id);

-- A void or return that arrived before its sale.completed. Drained in the sale handler's transaction.
CREATE TABLE loyalty.pending_reversals (
  tenant_id uuid NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('void', 'return')),
  source_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pending_reversals_pkey PRIMARY KEY (tenant_id, source_type, source_id)
);
CREATE INDEX pending_reversals_sale_idx ON loyalty.pending_reversals (tenant_id, sale_id);
CREATE INDEX pending_reversals_age_idx ON loyalty.pending_reversals (tenant_id, created_at);

CREATE TABLE loyalty.redemptions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  sale_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  points bigint NOT NULL CHECK (points > 0),
  value_minor bigint NOT NULL CHECK (value_minor >= 0),
  currency text NOT NULL,
  reward_id uuid,
  -- Account balance right after the debit (replays return the original result).
  balance_after bigint,
  mode text NOT NULL CHECK (mode IN ('online', 'settled_post_hoc')),
  flags text[] NOT NULL DEFAULT '{}' CHECK (flags <@ ARRAY['over_cap', 'insufficient_balance', 'account_closed', 'tender_mismatch', 'currency_mismatch']),
  resolved_at timestamptz,
  resolved_by uuid,
  -- First settlement (tendered, voided or abandoned). NULL = an online hold still waiting for its sale.
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT redemptions_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT redemptions_sale_uq UNIQUE (tenant_id, sale_id)
);
-- Abandon sweep (cross-tenant scan by age, so tenant_id cannot lead): only unsettled online holds, a small set.
CREATE INDEX redemptions_open_idx ON loyalty.redemptions (created_at) WHERE mode = 'online' AND settled_at IS NULL;
CREATE INDEX redemptions_customer_idx ON loyalty.redemptions (tenant_id, customer_id, created_at DESC);
-- Exception queue: unresolved flagged redemptions.
CREATE INDEX redemptions_flagged_idx ON loyalty.redemptions (tenant_id, created_at DESC, id DESC)
  WHERE cardinality(flags) > 0 AND resolved_at IS NULL;

CREATE TABLE loyalty.redemption_settlements (
  tenant_id uuid NOT NULL,
  redemption_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('tendered', 'voided', 'abandoned')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT redemption_settlements_pkey PRIMARY KEY (tenant_id, redemption_id, outcome)
);

ALTER TABLE "loyalty"."points_ledger" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."points_ledger" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."points_ledger" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."accounts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."accounts" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."accounts" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."sale_postings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."sale_postings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."sale_postings" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."earn_reversals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."earn_reversals" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."earn_reversals" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."pending_reversals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."pending_reversals" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."pending_reversals" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."redemptions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."redemptions" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."redemptions" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."redemption_settlements" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."redemption_settlements" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."redemption_settlements" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."settings" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."tiers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."tiers" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."tiers" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "loyalty"."rewards" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."rewards" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."rewards" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Least privilege: default privileges give wb_app SELECT, INSERT, UPDATE, DELETE, so revoke the rest and add back what
-- the use cases need. Ledger-family tables stay INSERT + SELECT. The workers (wb_worker) get nothing by default.
REVOKE UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA loyalty FROM wb_app;
-- Gate tables are written only by the consumer and settlement code, which run as wb_worker (grant below). wb_app reads them.
REVOKE INSERT ON loyalty.sale_postings, loyalty.earn_reversals, loyalty.pending_reversals, loyalty.redemption_settlements FROM wb_app;
-- Projection columns: written by post() only (the application's single writer).
GRANT UPDATE (status, balance, lifetime_earned, tier_id, expiry_checked_at, version, updated_at) ON loyalty.accounts TO wb_app, wb_worker;
GRANT UPDATE (resolved_at, resolved_by) ON loyalty.redemptions TO wb_app;
-- Settlement may flag a redemption (tender_mismatch) and stamps settled_at; nothing else about it ever changes.
GRANT UPDATE (flags, settled_at) ON loyalty.redemptions TO wb_worker;
GRANT UPDATE (expiry_swept_at) ON loyalty.settings TO wb_worker;
GRANT DELETE ON loyalty.pending_reversals TO wb_app, wb_worker;
-- Mutable configuration (If-Match on version).
GRANT UPDATE (enabled, currency, earn_minor_per_point, point_value_minor, expiry_months, offline_cap_bps, offline_cap_max_minor,
  pending_ttl_minutes, version, updated_at) ON loyalty.settings TO wb_app;
GRANT UPDATE (name, rank, min_lifetime_points, multiplier_bps, updated_at) ON loyalty.tiers TO wb_app;
GRANT UPDATE (name, cost_points, value_minor, currency, active, version, updated_at) ON loyalty.rewards TO wb_app;

GRANT SELECT, INSERT ON loyalty.points_ledger, loyalty.accounts, loyalty.sale_postings, loyalty.earn_reversals,
  loyalty.pending_reversals, loyalty.redemptions, loyalty.redemption_settlements TO wb_worker;
GRANT SELECT ON loyalty.settings, loyalty.tiers, loyalty.rewards TO wb_worker;

-- Find work across tenants (abandon sweep, expiry sweep): SELECT only, wb_worker only; writes stay tenant-scoped.
CREATE POLICY worker_jobs_read ON loyalty.redemptions FOR SELECT TO wb_worker USING (true);
CREATE POLICY worker_jobs_read ON loyalty.settings FOR SELECT TO wb_worker USING (true);
