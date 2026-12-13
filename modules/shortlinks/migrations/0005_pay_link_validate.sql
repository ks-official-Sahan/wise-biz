-- shortlinks: validate the 0004 checks in their own transaction (SHARE UPDATE EXCLUSIVE: reads and writes go on).
ALTER TABLE shortlinks.pay_links VALIDATE CONSTRAINT pay_links_revoked_check;
ALTER TABLE shortlinks.pay_links VALIDATE CONSTRAINT pay_links_expiry_check;
