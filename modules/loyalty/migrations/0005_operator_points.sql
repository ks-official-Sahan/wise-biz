-- loyalty: operator points and the branch leaderboard (P2-05e, ADR 0029 decision 4).
--   * Opt-in per tenant: operator_points_enabled defaults false; the other columns are the fixed rules, editable in settings.
--   * operator_activity: insert-only, one row per source event (sale or void), written by the consumer (wb_worker).
--     Exactly-once by unique (tenant_id, kind, sale_id). Voids carry points 0 and never subtract. `month` is the first
--     day of the event's UTC month. The monthly low-void bonus is computed when the leaderboard is read, not stored.
ALTER TABLE loyalty.settings
  ADD COLUMN operator_points_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN operator_minor_per_point integer NOT NULL DEFAULT 100 CHECK (operator_minor_per_point > 0),
  ADD COLUMN upsell_line_threshold integer NOT NULL DEFAULT 5 CHECK (upsell_line_threshold > 0),
  ADD COLUMN upsell_bonus_points integer NOT NULL DEFAULT 0 CHECK (upsell_bonus_points >= 0),
  ADD COLUMN low_void_bonus_points integer NOT NULL DEFAULT 0 CHECK (low_void_bonus_points >= 0),
  ADD COLUMN low_void_max_bps integer NOT NULL DEFAULT 200 CHECK (low_void_max_bps BETWEEN 0 AND 10000);

CREATE TABLE loyalty.operator_activity (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  operator_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('sale', 'void')),
  sale_id uuid NOT NULL,
  net_minor bigint NOT NULL CHECK (net_minor >= 0),
  line_count integer NOT NULL CHECK (line_count >= 0),
  points integer NOT NULL CHECK (points >= 0),
  occurred_at timestamptz NOT NULL,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  CONSTRAINT operator_activity_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT operator_activity_source_uq UNIQUE (tenant_id, kind, sale_id),
  CONSTRAINT operator_activity_void_chk CHECK (kind = 'sale' OR points = 0)
);
-- Leaderboard: one branch and month, grouped by operator.
CREATE INDEX operator_activity_board_idx ON loyalty.operator_activity (tenant_id, branch_id, month, operator_id);

ALTER TABLE "loyalty"."operator_activity" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."operator_activity" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."operator_activity" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON loyalty.operator_activity FROM wb_app;
GRANT SELECT ON loyalty.operator_activity TO wb_app;
GRANT SELECT, INSERT ON loyalty.operator_activity TO wb_worker;
REVOKE UPDATE, DELETE, TRUNCATE ON loyalty.operator_activity FROM wb_worker;

GRANT UPDATE (operator_points_enabled, operator_minor_per_point, upsell_line_threshold, upsell_bonus_points,
  low_void_bonus_points, low_void_max_bps) ON loyalty.settings TO wb_app;
