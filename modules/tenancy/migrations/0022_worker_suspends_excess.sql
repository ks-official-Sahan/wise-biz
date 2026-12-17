-- tenancy 0022: the downgrade consumer (P2-09 #33, wb_worker) suspends branches and memberships over the new plan's
-- limits. Column-level; the tenant_isolation policy (already covering wb_worker) keeps every write inside one tenant.
GRANT UPDATE (status) ON tenancy.branches, tenancy.memberships TO wb_worker;
GRANT SELECT ON tenancy.invites TO wb_worker;
