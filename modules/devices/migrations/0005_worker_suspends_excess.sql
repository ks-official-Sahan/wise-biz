-- devices 0005: the downgrade consumer (P2-09 #33, wb_worker) suspends terminals over the new plan's terminals.max.
GRANT UPDATE (status, status_changed_at) ON devices.devices TO wb_worker;
