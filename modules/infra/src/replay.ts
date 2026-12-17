import { createInTx, deliverInTx } from "@wise-biz/events";

import type { ConsumerDefinition, DeliverDeps, EventMessage } from "@wise-biz/events";
import type pg from "pg";

export interface ReplayDeps extends DeliverDeps {
  /** wb_worker pool: the same one the bus uses, so handler writes are tenant-scoped like a live delivery. */
  pool: pg.Pool;
  consumers: readonly ConsumerDefinition[];
  /** Per-attempt handler timeout (default 30 s). */
  timeoutMs?: number;
  /** Rows handled per run (default 20): each can take maxAttempts with backoff. */
  limit?: number;
}

interface Row {
  tenant_id: string;
  consumer: string;
  event_id: string;
  payload: unknown;
  topic: string | null;
  key: string | null;
  type: string | null;
  version: number | null;
  headers: Record<string, unknown> | null;
  event_created_at: Date | null;
}

/**
 * Worker job: delivers each requested dead letter to ONLY the consumer named on the row, in-process, on either bus
 * (no publish, no fan-out, nothing re-produced to Kafka). Runs through `deliverInTx` (shared tx.ts), so the
 * processed-event dedupe keeps a replay idempotent. Success = a processed row exists afterwards; a handler that fails
 * again re-parks the row (status back to open, request cleared, new error) inside deliverInTx.
 * Single runner at a time: the caller wraps it in the advisory-lock `exclusive` like every inventory job.
 */
export async function runDeadLetterReplays(deps: ReplayDeps): Promise<number> {
  const { pool } = deps;
  const byName = new Map(deps.consumers.map((c) => [c.name, c]));
  const inTx = createInTx(pool, deps.logger);
  // Index: dead_letters_replay_idx (partial: open rows with a pending request).
  const due = await pool.query<Row>(
    `select tenant_id, consumer, event_id, payload, topic, key, type, version, headers, event_created_at
       from infra.dead_letters
      where status = 'open' and replay_requested_at is not null
      order by replay_requested_at, id limit $1`,
    [deps.limit ?? 20],
  );
  let done = 0;
  for (const r of due.rows) {
    const consumer = byName.get(r.consumer);
    // No consumer here (renamed/removed) or no stored envelope: leave the row open and drop the request.
    if (
      consumer === undefined ||
      r.type === null ||
      r.topic === null ||
      r.key === null ||
      r.version === null ||
      r.event_created_at === null
    ) {
      await clearRequest(pool, r);
      continue;
    }
    const event: EventMessage = {
      id: r.event_id,
      tenantId: r.tenant_id,
      topic: r.topic,
      key: r.key,
      type: r.type,
      version: r.version,
      payload: r.payload,
      headers: r.headers ?? {},
      createdAt: r.event_created_at,
    };
    await deliverInTx(deps, inTx, deps.timeoutMs ?? 30_000, consumer, event);
    // Outcome by the dedupe table, not by deliverInTx's "ok" (that is also "ok" when it re-parked).
    // Index: processed_events_pkey (consumer, tenant_id, event_id).
    const res = await pool.query(
      `update infra.dead_letters d
          set status = 'replayed', resolved_by = d.replay_requested_by, resolved_at = now(), replay_requested_at = null
        where d.tenant_id = $1 and d.consumer = $2 and d.event_id = $3 and d.status = 'open'
          and exists (select 1 from infra.processed_events p
                       where p.consumer = d.consumer and p.tenant_id = d.tenant_id and p.event_id = d.event_id)`,
      [r.tenant_id, r.consumer, r.event_id],
    );
    if (res.rowCount === 0) await clearRequest(pool, r);
    else done++;
  }
  return done;
}

async function clearRequest(pool: pg.Pool, r: Row): Promise<void> {
  await pool.query(
    `update infra.dead_letters set replay_requested_at = null
      where tenant_id = $1 and consumer = $2 and event_id = $3 and status = 'open'`,
    [r.tenant_id, r.consumer, r.event_id],
  );
}
