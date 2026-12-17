-- tenancy 0020: branch suspension (P2-09 #28). A suspended branch keeps its data readable but opens no new shifts, and
-- does not count toward branches.max. Archiving (archived_at) is separate and stays as is.
ALTER TABLE tenancy.branches
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'));

GRANT UPDATE (status) ON tenancy.branches TO wb_app;
