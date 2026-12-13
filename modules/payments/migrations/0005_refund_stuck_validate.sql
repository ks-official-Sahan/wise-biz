-- payments: validate the 0004 kind check in its own transaction (SHARE UPDATE EXCLUSIVE: reads and writes go on).
ALTER TABLE payments.recon_issues VALIDATE CONSTRAINT recon_issues_kind_check;
