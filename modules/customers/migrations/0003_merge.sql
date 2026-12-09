-- Customer duplicate merge (P2-05d, ADR 0028). The source of a merge stays as a tombstone: merged_into names the target,
-- merged_at says when. Its phone, email and note move to the target (or are dropped), so its hashes free the unique
-- indexes. Orders, points and queued terminal sales that name the old id keep resolving through merged_into.
ALTER TABLE customers.customers ADD COLUMN merged_into uuid;
ALTER TABLE customers.customers ADD COLUMN merged_at timestamptz;
ALTER TABLE customers.customers ADD CONSTRAINT customers_merged_pair_chk
  CHECK ((merged_into IS NULL) = (merged_at IS NULL));
-- A tombstone is never also an erased row, and never points at itself.
ALTER TABLE customers.customers ADD CONSTRAINT customers_merged_chk
  CHECK (merged_into IS NULL OR (erased_at IS NULL AND merged_into <> id));
ALTER TABLE customers.customers ADD CONSTRAINT customers_merged_into_fk
  FOREIGN KEY (tenant_id, merged_into) REFERENCES customers.customers (tenant_id, id);

-- Merged rows leave the name search and the keyset list: the partial index drops them, and the queries say so.
DROP INDEX customers.customers_name_idx;
CREATE INDEX customers_name_idx ON customers.customers (tenant_id, name_key, id)
  WHERE erased_at IS NULL AND merged_at IS NULL;

GRANT UPDATE (merged_into, merged_at, possible_duplicate_of) ON customers.customers TO wb_app;
-- Merge re-points the source's addresses to the target (ciphertext is bound to the address id, so it stays readable).
GRANT UPDATE (customer_id) ON customers.addresses TO wb_app;

-- The tombstone keeps no PII: merge clears its display_name and group_id (name_key is generated from it), so a GDPR erase
-- of the target leaves nothing behind. A tombstone may therefore have no name.
ALTER TABLE customers.customers DROP CONSTRAINT customers_name_chk;
ALTER TABLE customers.customers ADD CONSTRAINT customers_name_chk
  CHECK (display_name IS NOT NULL OR erased_at IS NOT NULL OR merged_at IS NOT NULL);
-- Merge re-points the source's consent records to the target (id and recorded_at unchanged, so latest-wins holds and
-- opt-outs follow the person). Only the owner column is updatable; the evidence itself stays immutable.
GRANT UPDATE (customer_id) ON customers.consents TO wb_app;
