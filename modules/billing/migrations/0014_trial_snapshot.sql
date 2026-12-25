-- billing 0014: trial extend and its restore run on wb_platform (ADR 0054), in tenant scope (tenant_isolation).
-- Adds to the columns billing 0012 already grants.

SET LOCAL lock_timeout = '5s';

GRANT SELECT (status, trial_ends_at, created_at) ON billing.subscriptions TO wb_platform;
GRANT UPDATE (trial_ends_at) ON billing.subscriptions TO wb_platform;
