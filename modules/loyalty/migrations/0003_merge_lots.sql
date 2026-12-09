-- loyalty: carried expiry lots (P2-05e, ADR 0029 decision 1).
--   * A merge posts one merge_in per open lot of the source, each with the lot's expires_at. origin_id points a carried lot
--     at the credit it came from (the root: a lot merged again keeps the first origin), so a void or return after a merge
--     finds the original earn row and its carried lots. NULL on every other row. No foreign key: same table, insert-only.
--   * points_ledger keeps its RLS policy, grants and replay key; the column adds no new access path.
ALTER TABLE loyalty.points_ledger ADD COLUMN origin_id uuid;
-- liveReversal: carried lots of one earn, tenant first. Partial: only merge_in lots carry an origin.
CREATE INDEX points_ledger_origin_idx ON loyalty.points_ledger (tenant_id, origin_id) WHERE origin_id IS NOT NULL;
