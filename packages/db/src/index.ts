export { checkPoolRole, createDb, createPool, DbRoleError } from "./pool.ts";
export type { Db, PoolOptions } from "./pool.ts";
export { isUuidV7, withLookupTx, withTenantTx, withUserTx } from "./tx.ts";
export { isReplicaUnavailable, withReadTx } from "./read-tx.ts";
export type { LookupCtx, TenantCtx, TxHandle, UserCtx } from "./tx.ts";
export {
  findGlobalSchemaLeaks,
  findPlatformPolicyRoleLeaks,
  findTablesWithoutRls,
  rlsSql,
} from "./rls.ts";
export { MIGRATE_LOCK_KEY, listMigrations, migrate } from "./migrator.ts";
export type { AppliedMigration, ModuleEntry } from "./migrator.ts";
export { loadGlobalSchemas, loadRegistry } from "./registry.ts";
export { countQueries, instrumentPool } from "./query-counter.ts";
export { appendOutbox } from "./infra/outbox.ts";
export { platformWritesEnabled } from "./infra/platform-flags.ts";
export type { OutboxEvent } from "./infra/outbox.ts";
export {
  claimOutboxBatch,
  markPublished,
  oldestUnpublishedAgeMs,
  pruneOutbox,
  pruneProcessedEvents,
  quarantineExhausted,
  releaseClaims,
} from "./infra/relay.ts";
export {
  DEAD_LETTERS_OPEN_SQL,
  openDeadLettersByConsumer,
  recordDeadLetter,
  recordProcessed,
} from "./infra/dead-letters.ts";
export type { OutboxKey, OutboxRow } from "./infra/relay.ts";
export { appendAudit } from "./audit/append.ts";
export {
  RESTORABLE_KINDS,
  changedRows,
  pruneSnapshots,
  readSnapshot,
  writeSnapshot,
} from "./audit/snapshots.ts";
export type {
  CapturedRow,
  ChangedRow,
  Restorable,
  RestorableKind,
  RowImage,
  Snapshot,
} from "./audit/snapshots.ts";
export type { AuditActorType, AuditEntry } from "./audit/append.ts";
export { chainTenant, listTenantsWithUnchained } from "./audit/chainer.ts";
export { buildDailyAnchor, loadChain, verifyTenantChain } from "./audit/verify.ts";
export type {
  AnchorResult,
  AuditAnchor,
  AuditChainRow,
  TenantVerifyResult,
} from "./audit/verify.ts";
export { auditPartitionHorizon, ensureAuditPartitions } from "./audit/partitions.ts";
export {
  lockIdempotencyKey,
  pruneIdempotencyKeys,
  saveIdempotencyResponse,
} from "./idempotency/keys.ts";
export type { IdempotencyLock, StoredResponse } from "./idempotency/keys.ts";
