import type pg from "pg";

/** Consumer helpers take a CLIENT in the consumer's tx; the metrics read takes a POOL. */
type Client = Pick<pg.ClientBase, "query">;

/** Consumer idempotency (call inside the consumer's tx): true the first time, false for a duplicate. */
export async function recordProcessed(
  client: Client,
  p: Readonly<{ tenantId: string; consumer: string; eventId: string }>,
): Promise<boolean> {
  const res = await client.query(
    `insert into infra.processed_events (tenant_id, consumer, event_id) values ($1, $2, $3)
     on conflict (consumer, tenant_id, event_id) do nothing returning 1`,
    [p.tenantId, p.consumer, p.eventId],
  );
  return res.rowCount === 1;
}

const MAX_ERROR = 1000;

/**
 * Park a failed event (call inside the consumer's tx). Error: control chars (incl. NUL) stripped except \n\t,
 * first line only, <= 1000 chars. Re-parking updates attempts/error/failed_at. True when newly inserted.
 */
export async function recordDeadLetter(
  client: Client,
  p: Readonly<{
    tenantId: string;
    consumer: string;
    eventId: string;
    error: string;
    attempts: number;
    payload: unknown;
    /** Envelope kept so platform staff can filter by type and replay the exact event (P2-01e). */
    event?: Readonly<{
      topic: string;
      key: string;
      type: string;
      version: number;
      headers: unknown;
      createdAt: Date;
    }>;
  }>,
): Promise<boolean> {
  // eslint-disable-next-line no-control-regex -- stripping NUL/control chars is the point
  const clean = p.error.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  const error = (clean.split("\n", 1)[0] ?? "").slice(0, MAX_ERROR) || "unknown error";
  const res = await client.query<{ inserted: boolean }>(
    `insert into infra.dead_letters (tenant_id, consumer, event_id, error, attempts, payload,
       topic, key, type, version, headers, event_created_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12)
     on conflict (consumer, tenant_id, event_id) do update
       set attempts = excluded.attempts, error = excluded.error, failed_at = now(),
           -- a fresh failure reopens the row (never a discarded one) and drops any pending replay request or earlier resolution
           status = 'open', resolved_by = null, resolved_at = null, discard_reason = null,
           replay_requested_at = null, replay_requested_by = null, replay_reason = null
       where infra.dead_letters.status <> 'discarded'
     returning (xmax = 0) as inserted`,
    [
      p.tenantId,
      p.consumer,
      p.eventId,
      error,
      p.attempts,
      JSON.stringify(p.payload),
      p.event?.topic ?? null,
      p.event?.key ?? null,
      p.event?.type ?? null,
      p.event?.version ?? null,
      p.event === undefined ? null : JSON.stringify(p.event.headers),
      p.event?.createdAt ?? null,
    ],
  );
  return res.rows[0]?.inserted === true;
}

/** SQL for `openDeadLettersByConsumer`. Index: dead_letters_status_idx (status leads). */
export const DEAD_LETTERS_OPEN_SQL =
  "select consumer, count(*)::int as count from infra.dead_letters where status = 'open' group by consumer";

/** Open dead letters per consumer (consumers with none are absent). Run as wb_worker. */
export async function openDeadLettersByConsumer(
  pool: Pick<pg.Pool, "query">,
): Promise<{ consumer: string; count: number }[]> {
  const r = await pool.query<{ consumer: string; count: number }>(DEAD_LETTERS_OPEN_SQL);
  return r.rows;
}
