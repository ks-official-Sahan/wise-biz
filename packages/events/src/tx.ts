import { recordDeadLetter, recordProcessed } from "@wise-biz/db";

import { deliver, describeError, safe } from "./deliver.ts";

import type { ConsumerDefinition } from "./consumer.ts";
import type { DeliverDeps } from "./deliver.ts";
import type { BusLogger, EventMessage } from "./message.ts";
import type { Pool, PoolClient } from "pg";

export type InTx = <T>(
  event: EventMessage,
  body: (client: PoolClient) => Promise<T>,
  limitMs?: number,
) => Promise<T>;

const toError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

/**
 * BEGIN -> tenant scope + statement_timeout -> body -> COMMIT (verified). On any failure the tx is rolled
 * back; if that is impossible (rollback fails, or the body timed out and may still hold the connection)
 * the client is destroyed via release(err) so a busy/unknown connection never returns to the pool.
 * Shared by the pg and kafka buses: every consumer tx runs under the event's tenant (RLS applies).
 */
export function createInTx(pool: Pool, logger: BusLogger): InTx {
  return async function inTx<T>(
    event: EventMessage,
    body: (client: PoolClient) => Promise<T>,
    limitMs?: number,
  ): Promise<T> {
    const client = await pool.connect();
    let broken: Error | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      await client.query("BEGIN");
      try {
        await client.query(
          "select set_config('app.tenant_id', $1, true), set_config('app.request_id', $2, true), set_config('statement_timeout', $3, true)",
          [event.tenantId, event.id, String(limitMs ?? 0)],
        );
        let work = body(client);
        if (limitMs !== undefined) {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              broken = new Error(`handler timed out after ${String(limitMs)} ms`);
              reject(broken);
            }, limitMs);
          });
          work.catch(() => undefined); // a late rejection after the race is settled must not be unhandled
          work = Promise.race([work, timeout]);
        }
        const result = await work;
        if (timer) clearTimeout(timer);
        const done = await client.query("COMMIT");
        // An aborted tx (handler swallowed a SQL error) answers COMMIT with the ROLLBACK tag.
        if (done.command !== "COMMIT") throw new Error("transaction aborted: commit rolled back");
        return result;
      } catch (err) {
        if (broken === undefined) {
          try {
            await client.query("ROLLBACK");
          } catch (rbErr) {
            broken = toError(rbErr);
            safe(() => {
              logger.error(
                { tenantId: event.tenantId, eventId: event.id, ...describeError(rbErr) },
                "rollback failed; connection destroyed",
              );
            });
          }
        }
        throw err;
      }
    } finally {
      if (timer) clearTimeout(timer);
      client.release(broken); // truthy arg destroys a connection in an unknown state
    }
  };
}

/**
 * One (event, consumer) pair: each attempt is a tenant-scoped tx that records the event as processed and
 * runs the handler (both commit or roll back together); exhausted retries park a dead letter in its own tx.
 */
export function deliverInTx(
  deps: DeliverDeps,
  inTx: InTx,
  timeoutMs: number,
  consumer: ConsumerDefinition,
  event: EventMessage,
  /** Runs after the dead-letter row committed (kafka: copy to `*.dlq`). A throw counts as a parking failure. */
  afterDeadLetter?: (error: string, attempts: number) => Promise<void>,
): Promise<"ok" | "failed"> {
  return deliver(
    deps,
    consumer,
    event,
    (attempt) =>
      inTx(
        event,
        async (client) => {
          const first = await recordProcessed(client, {
            tenantId: event.tenantId,
            consumer: consumer.name,
            eventId: event.id,
          });
          if (!first) return "duplicate" as const;
          await consumer.handle(event, { client, logger: deps.logger, attempt });
          return "done" as const;
        },
        timeoutMs,
      ),
    async (error, attempts) => {
      await inTx(
        event,
        async (client) => {
          await recordDeadLetter(client, {
            tenantId: event.tenantId,
            consumer: consumer.name,
            eventId: event.id,
            error,
            attempts,
            payload: event.payload,
            event: {
              topic: event.topic,
              key: event.key,
              type: event.type,
              version: event.version,
              headers: event.headers,
              createdAt: event.createdAt,
            },
          });
        },
        timeoutMs,
      );
      await afterDeadLetter?.(error, attempts);
    },
  );
}
