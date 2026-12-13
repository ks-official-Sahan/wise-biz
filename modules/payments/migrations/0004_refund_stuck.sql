-- payments: a refund the gateway refused 10 times opens a reconciliation issue (P2-08e).
--
-- Decisions:
--   * The refund stays `pending` with its amount reserved (it may still be held by the gateway); the issue tells
--     staff to check it. subject_id is the refund id, so one issue per refund (recon_issues_subject_key).
--   * The constraint is swapped NOT VALID here and validated in 0005, a separate transaction, so this file's ACCESS
--     EXCLUSIVE lock does not wait on a scan of existing issues.

ALTER TABLE payments.recon_issues DROP CONSTRAINT recon_issues_kind_check;
ALTER TABLE payments.recon_issues ADD CONSTRAINT recon_issues_kind_check
  CHECK (kind IN ('missing_capture', 'missing_refund', 'unexpected_capture', 'unexpected_refund', 'amount_mismatch',
    'refund_state_mismatch', 'unclaimed_capture', 'refund_stuck')) NOT VALID;
