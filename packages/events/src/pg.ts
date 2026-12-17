import { ConsumerRouter } from "./router.ts";
import { createInTx, deliverInTx } from "./tx.ts";

import type { EventBus } from "./bus.ts";
import type { BackoffOptions } from "./deliver.ts";
import type { BusLogger, EventMessage, EventRef, OnMetric, PublishResult } from "./message.ts";
import type { Pool } from "pg";

export const DEFAULT_HANDLER_TIMEOUT_MS = 30_000;

export type PgBusOptions = Readonly<{
  /** Pool connected as wb_worker. */
  pool: Pool;
  logger: BusLogger;
  backoff?: BackoffOptions;
  onMetric?: OnMetric | undefined;
  /** Per (event, consumer) attempt: statement_timeout + hard timer (default 30 s). */
  handlerTimeoutMs?: number;
}>;

/**
 * Postgres bus. publish() delivers synchronously to every matching consumer; each (event, consumer)
 * pair runs in its own transaction: recordProcessed + handler commit or roll back together, so a
 * failed handler leaves no processed row and a redelivery is a no-op once it has succeeded.
 * Events in a batch are handled in order (per-key ordering); consumers are independent of each other.
 *
 * Security model: consumers connect as wb_worker (cross-tenant by explicit policies on infra.*), but
 * every consumer tx starts with `set_config('app.tenant_id', <event tenant>, true)` and
 * `app.request_id = <event id>`, so RLS-scoped writes done by a handler are tenant-scoped like an API request.
 */
export function createPgBus(opts: PgBusOptions): EventBus {
  const { pool, logger } = opts;
  const timeoutMs = opts.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1)
    throw new Error("createPgBus: handlerTimeoutMs must be an integer >= 1");
  const router = new ConsumerRouter();
  const inflight = new Set<Promise<PublishResult>>();
  let stopped = false;

  const inTx = createInTx(pool, logger);

  async function run(batch: readonly EventMessage[]): Promise<PublishResult> {
    const deps = { logger, onMetric: opts.onMetric, backoff: opts.backoff };
    const delivered: EventRef[] = [];
    const failed: EventRef[] = [];
    for (const event of batch) {
      let ok = true;
      for (const consumer of router.match(event.type, event.version)) {
        const r = await deliverInTx(deps, inTx, timeoutMs, consumer, event);
        if (r === "failed") ok = false;
      }
      (ok ? delivered : failed).push({ tenantId: event.tenantId, id: event.id });
    }
    return { delivered, failed };
  }

  return {
    subscribe: (c) => {
      router.add(c);
    },
    publish: async (batch) => {
      if (stopped) throw new Error("event bus stopped");
      const p = run(batch);
      inflight.add(p);
      try {
        return await p;
      } finally {
        inflight.delete(p);
      }
    },
    start: () => Promise.resolve(),
    stop: async () => {
      stopped = true;
      await Promise.allSettled([...inflight]);
    },
  };
}
