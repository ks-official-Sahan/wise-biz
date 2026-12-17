-- billing 0009: self-serve upgrade (P2-09 #32). The tenant-facing upgrade command moves the plan and the period end in
-- the same tx as the prorated invoice; status is lifted trialing -> active. Pending-change columns are already granted (0006).
GRANT UPDATE (plan_id, current_period_end, status) ON billing.subscriptions TO wb_app;
