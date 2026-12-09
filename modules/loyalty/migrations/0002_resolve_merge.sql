-- loyalty: anonymous loyalty tender flag, customer merge aliases and merge ledger kinds (P2-05d, ADR 0028).
--   * A loyalty tender on a sale with no customer debits nobody: it is recorded as a settled_post_hoc redemption with no
--     customer and the flag no_customer, so the review queue sees it.
--   * customers.customer.merged moves the source's points to the target with paired merge_out / merge_in rows and records an
--     alias source -> target. Earn, settle, redeem and lookup for the old id resolve through the alias (one PK lookup).

ALTER TABLE loyalty.redemptions ALTER COLUMN customer_id DROP NOT NULL;
ALTER TABLE loyalty.redemptions DROP CONSTRAINT redemptions_flags_check;
ALTER TABLE loyalty.redemptions ADD CONSTRAINT redemptions_flags_check
  CHECK (flags <@ ARRAY['over_cap', 'insufficient_balance', 'account_closed', 'tender_mismatch', 'currency_mismatch', 'no_customer']);
ALTER TABLE loyalty.redemptions ADD CONSTRAINT redemptions_customer_chk
  CHECK (customer_id IS NOT NULL OR 'no_customer' = ANY(flags));

ALTER TABLE loyalty.points_ledger DROP CONSTRAINT points_ledger_entry_kind_check;
ALTER TABLE loyalty.points_ledger ADD CONSTRAINT points_ledger_entry_kind_check
  CHECK (entry_kind IN ('earn', 'redeem', 'reverse_earn', 'reverse_redeem', 'expire', 'adjust', 'erase', 'merge_out', 'merge_in'));
-- Lifetime moved by a merge row (points are the balance part). NULL = derived from the kind: points for earn and reverse_earn.
ALTER TABLE loyalty.points_ledger ADD COLUMN lifetime_delta bigint;

CREATE TABLE loyalty.customer_aliases (
  tenant_id uuid NOT NULL,
  source_id uuid NOT NULL,
  target_id uuid NOT NULL CHECK (target_id <> source_id),
  merged_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_aliases_pkey PRIMARY KEY (tenant_id, source_id)
);
-- Collapsing a chain (A -> B, then B -> C makes A -> C) finds the rows that point at the new source.
CREATE INDEX customer_aliases_target_idx ON loyalty.customer_aliases (tenant_id, target_id);

ALTER TABLE "loyalty"."customer_aliases" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "loyalty"."customer_aliases" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "loyalty"."customer_aliases" USING ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK ("tenant_id" = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Written only by the merge consumer (wb_worker); wb_app reads it to resolve ids.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON loyalty.customer_aliases FROM wb_app;
GRANT SELECT, INSERT ON loyalty.customer_aliases TO wb_worker;
GRANT UPDATE (target_id) ON loyalty.customer_aliases TO wb_worker;
