-- loyalty: validate the checks 0006 added NOT VALID (SHARE UPDATE EXCLUSIVE: reads and writes go on during the scan).
ALTER TABLE loyalty.points_ledger VALIDATE CONSTRAINT points_ledger_entry_kind_check;
ALTER TABLE loyalty.points_ledger VALIDATE CONSTRAINT points_ledger_sign_chk;
ALTER TABLE loyalty.accounts VALIDATE CONSTRAINT accounts_pending_minor_check;
ALTER TABLE loyalty.sale_postings VALIDATE CONSTRAINT sale_postings_roundup_check;
