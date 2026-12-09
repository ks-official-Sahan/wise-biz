-- A terminal can create a customer through a sync command (P2-05c, ADR 0027). There is no user then, so the creator is
-- the terminal: exactly one of created_by (user) or created_by_terminal is set. RLS and grants are unchanged (all three
-- columns are written only at INSERT).
ALTER TABLE customers.customers ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE customers.customers ADD COLUMN created_by_terminal uuid;
ALTER TABLE customers.customers ADD CONSTRAINT customers_creator_chk
  CHECK (num_nonnulls(created_by, created_by_terminal) = 1);
-- An offline quick-create whose phone or email already belongs to a customer keeps its own id (queued sales name it)
-- without the clashing field, and points here for a merge in the console. Never sent to a terminal.
ALTER TABLE customers.customers ADD COLUMN possible_duplicate_of uuid;
CREATE INDEX customers_possible_dup_idx ON customers.customers (tenant_id, possible_duplicate_of)
  WHERE possible_duplicate_of IS NOT NULL;
