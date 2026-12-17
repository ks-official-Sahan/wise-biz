-- P2-01d: per-key ordering across relay replicas. The claim skips a row while an older unpublished row with the
-- same (topic, key) is outside the claim; that lookup walks this partial index (tenant_id does not lead: the relay
-- reads all tenants, and `key` already carries the tenant id).
CREATE INDEX outbox_key_unpublished_idx ON infra.outbox (topic, key, created_at, id)
  WHERE published_at IS NULL AND quarantined_at IS NULL;
