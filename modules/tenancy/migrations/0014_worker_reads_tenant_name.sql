-- The orders expiry sweep tells the customer their order was cancelled, and the email is signed with the business name
-- (P2-06b). Column-level and read-only: wb_worker sees the name of the tenant it has set (RLS tenant_isolation), nothing
-- else about the tenant.
GRANT SELECT (tenant_id, name) ON tenancy.tenants TO wb_worker;
