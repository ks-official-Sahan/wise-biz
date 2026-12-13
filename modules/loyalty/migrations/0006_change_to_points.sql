-- loyalty: change kept as points (P2-08f, ADR 0037).
--
-- Decisions:
--   * Two ledger kinds: roundup (points > 0, credited from a sale's kept change) and reverse_roundup (points < 0, taken
--     back by the sale's void). Neither moves lifetime_earned, so neither moves the tier. A roundup credit has no
--     expires_at: the customer paid money for it.
--   * accounts.pending_minor: the part of a point carried in money until it adds up to a whole point. Written only by
--     the consumer, under the customer lock.
--   * sale_postings.roundup_minor / roundup_points: what the sale credited (0 when the program was off, in another
--     currency or the account closed). roundup_voided is the exactly-once gate of the void: a redelivered void, or a
--     void parked before its sale, flips it once.
--   * Constraints are added NOT VALID and validated in 0007, so this file's locks do not wait on a table scan. The kind
--     and sign checks are replaced, not widened in place (a CHECK cannot be altered).
ALTER TABLE loyalty.points_ledger DROP CONSTRAINT points_ledger_entry_kind_check;
ALTER TABLE loyalty.points_ledger ADD CONSTRAINT points_ledger_entry_kind_check
  CHECK (entry_kind IN ('earn', 'redeem', 'reverse_earn', 'reverse_redeem', 'expire', 'adjust', 'erase', 'merge_out',
    'merge_in', 'roundup', 'reverse_roundup')) NOT VALID;
ALTER TABLE loyalty.points_ledger DROP CONSTRAINT points_ledger_sign_chk;
ALTER TABLE loyalty.points_ledger ADD CONSTRAINT points_ledger_sign_chk CHECK (
    CASE entry_kind
      WHEN 'earn' THEN points > 0
      WHEN 'reverse_redeem' THEN points > 0
      WHEN 'roundup' THEN points > 0
      WHEN 'redeem' THEN points < 0
      WHEN 'reverse_earn' THEN points < 0
      WHEN 'reverse_roundup' THEN points < 0
      WHEN 'expire' THEN points < 0
      WHEN 'adjust' THEN points <> 0
      ELSE true -- erase: zeroes the balance, so the sign follows it (0 when the balance is already 0)
    END) NOT VALID;

ALTER TABLE loyalty.accounts ADD COLUMN pending_minor bigint NOT NULL DEFAULT 0;
ALTER TABLE loyalty.accounts ADD CONSTRAINT accounts_pending_minor_check CHECK (pending_minor >= 0) NOT VALID;
GRANT UPDATE (pending_minor) ON loyalty.accounts TO wb_worker;

ALTER TABLE loyalty.sale_postings
  ADD COLUMN roundup_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN roundup_points bigint NOT NULL DEFAULT 0,
  ADD COLUMN roundup_voided boolean NOT NULL DEFAULT false;
ALTER TABLE loyalty.sale_postings ADD CONSTRAINT sale_postings_roundup_check
  CHECK (roundup_minor >= 0 AND roundup_points >= 0) NOT VALID;
GRANT UPDATE (roundup_voided) ON loyalty.sale_postings TO wb_worker;
