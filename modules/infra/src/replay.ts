import { appendAudit, platformWritesEnabled } from "@wise-biz/db";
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
 * The platform kill switch is read in the attempt tx: while it is off nothing is sent and the request is cancelled.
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
    // The wrapped handler runs in deliverInTx's attempt tx: lock the row, re-check it is still open, run the real
    // handler, flip to 'replayed' and audit, all in that one tx. A row discarded after the select above is skipped
    // (no handler, no retry, no dead letter): the processed row inserted for this attempt is removed again.
    const outcome = { replayed: false };
    const guarded: ConsumerDefinition = {
      ...consumer,
      handle: async (ev, ctx) => {
        const { client } = ctx;
        // Flag lock before the row lock, the same order as a flip, so the two cannot deadlock.
        const enabled = await platformWritesEnabled(client);
        // Index: dead_letters_consumer_event_key (consumer, tenant_id, event_id).
        const cur = await client.query<{
          id: string;
          replay_requested_by: string | null;
          replay_reason: string | null;
        }>(
          `select id, replay_requested_by, replay_reason from infra.dead_letters
            where tenant_id = $1 and consumer = $2 and event_id = $3 and status = 'open' and replay_requested_at is not null
              for update`,
          [ev.tenantId, consumer.name, ev.id],
        );
        const dl = cur.rows[0];
        if (dl === undefined || !enabled) {
          await client.query(
            "delete from infra.processed_events where tenant_id = $1 and consumer = $2 and event_id = $3",
            [ev.tenantId, consumer.name, ev.id],
          );
          if (dl !== undefined) {
            await client.query(
              "update infra.dead_letters set replay_requested_at = null where tenant_id = $1 and id = $2",
              [ev.tenantId, dl.id],
            );
            await appendAudit(client, [
              {
                actorType: "system",
                actorId: "worker:dead-letter-replay",
                action: "infra.dead_letter.replay_cancelled",
                entity: "dead_letter",
                entityId: dl.id,
                after: { consumer: consumer.name, eventId: ev.id },
                requestId: ev.id,
              },
            ]);
          }
          return;
        }
        await consumer.handle(ev, ctx);
        await client.query(
          `update infra.dead_letters
              set status = 'replayed', resolved_by = replay_requested_by, resolved_at = now(), replay_requested_at = null
            where tenant_id = $1 and id = $2`,
          [ev.tenantId, dl.id],
        );
        await appendAudit(client, [
          {
            actorType: "system",
            actorId: "worker:dead-letter-replay",
            action: "infra.dead_letter.replayed",
            entity: "dead_letter",
            entityId: dl.id,
            after: { consumer: consumer.name, eventId: ev.id, requestedBy: dl.replay_requested_by },
            ...(dl.replay_reason === null ? {} : { reason: dl.replay_reason }),
            requestId: ev.id,
          },
        ]);
        outcome.replayed = true;
      },
    };
    await deliverInTx(deps, inTx, deps.timeoutMs ?? 30_000, guarded, event);
    if (outcome.replayed) done++;
    else await clearRequest(pool, r);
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
