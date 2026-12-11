-- A shopper signing in on the storefront (P2-07c) creates a customer with no user and no terminal behind it. The
-- creator is then the channel: exactly one of created_by, created_by_terminal or created_via is set. Written only at
-- INSERT, so RLS and grants are unchanged.
ALTER TABLE customers.customers ADD COLUMN created_via text
  CONSTRAINT customers_created_via_chk CHECK (created_via IN ('storefront'));
ALTER TABLE customers.customers DROP CONSTRAINT customers_creator_chk;
ALTER TABLE customers.customers ADD CONSTRAINT customers_creator_chk
  CHECK (num_nonnulls(created_by, created_by_terminal, created_via) = 1);
