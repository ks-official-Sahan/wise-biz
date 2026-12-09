import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";

import { cancelLocked, loadRow } from "./application/orders.ts";
import { today } from "./application/shared.ts";

import type { DocsPort, InventoryPort } from "./port.ts";
import type { CommandContext } from "@wise-biz/module-kit";
import type pg from "pg";

/** The actor on audit rows and events the sweep writes. A fixed UUIDv7 so tenants can recognise "the system". */
export const SYSTEM_ACTOR = "00000000-0000-7000-8000-000000000001";

export interface ExpireDeps {
  /** wb_worker pool: scans across tenants and runs the tenant-scoped writes (column grants in the migrations). */
  readonly pool: pg.Pool;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  /** Releases holds. Wired by the composition root, same function the module uses. */
  readonly inventory: Pick<InventoryPort, "releaseReservations">;
  /** Signs the cancellation message the sweep queues for the customer. */
  readonly docs: Pick<DocsPort, "letterhead">;
  /** Failure log. Defaults to one JSON line on stderr. Never receives customer data. */
  readonly logger?: { error(obj: object, msg?: string): void };
}

const BATCH = 200;
const OPEN_QUOTE = "('draft', 'sent', 'accepted')";

const defaultLogger = {
  error: (obj: object, msg?: string) =>
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`),
};

function group<T extends { tenant_id: string }>(rows: readonly T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) m.set(r.tenant_id, [...(m.get(r.tenant_id) ?? []), r]);
  return m;
}

/**
 * Sweep for the workers (the caller wraps it in an advisory lock, like inventory's `exclusive`). Idempotent:
 *  1. cancels confirmed orders whose unpaid hold passed its deadline and releases their stock (paying clears the
 *     deadline, so a paid order is never swept; each row is re-checked under its lock);
 *  2. marks quotes past `valid_until` as expired.
 * A failed write is logged by ids and error message only and skipped for the rest of the run; the sweep moves on. Returns how many orders and quotes it changed.
 */
export async function runOrderExpirySweep(deps: ExpireDeps): Promise<number> {
  const now = deps.now();
  const scan = deps.pool;
  const log = deps.logger ?? defaultLogger;
  const ctxFor = (tenantId: string, job: string): CommandContext => ({
    tenant: { tenantId, userId: SYSTEM_ACTOR, requestId: `job-${job}` },
    userId: SYSTEM_ACTOR,
    requestId: `job-${job}`,
    now,
    ids: deps.ids,
  });
  const audit = (job: string, action: string, entityId: string, after: unknown) => ({
    actorType: "system" as const,
    actorId: SYSTEM_ACTOR,
    action,
    entity: job,
    entityId,
    after,
    requestId: `job-${job}`,
  });

  // Ids (orders) and tenants (quotes) whose write failed this run: skipped so one bad row cannot stall the sweep.
  const failedOrders: string[] = [];
  const failedTenants: string[] = [];
  const fail = (job: string, tenantId: string, err: unknown, extra: object = {}) => {
    log.error(
      {
        job,
        tenant_id: tenantId,
        ...extra,
        error: err instanceof Error ? err.message : String(err),
      },
      "orders sweep: write failed",
    );
  };

  let orders = 0;
  for (;;) {
    // Index: orders_hold_idx (partial, by deadline).
    const due = await scan.query<{ tenant_id: string; id: string }>(
      `select tenant_id, id from orders.orders
        where status = 'confirmed' and hold_expires_at is not null and hold_expires_at < $1
          and not (id = any($3::uuid[]))
        order by hold_expires_at limit $2`,
      [now, BATCH, failedOrders],
    );
    // One transaction per order: locks stay short (order row, then its balances) and a failure rolls back one order only.
    for (const { tenant_id: tenantId, id } of due.rows) {
      try {
        orders += await withTenantTx(
          scan,
          { tenantId, userId: SYSTEM_ACTOR, requestId: "job-expire-orders" },
          async (tx) => {
            const o = await loadRow(tx, tenantId, id, true);
            const stillDue =
              o.status === "confirmed" &&
              o.hold_expires_at !== null &&
              o.hold_expires_at < now &&
              Number(o.paid_minor) === 0;
            if (!stillDue) return 0;
            const r = await cancelLocked(tx, ctxFor(tenantId, "expire-orders"), o, deps, {
              reason: "hold_expired",
              canRefund: true,
            });
            await appendOutbox(tx, r.events);
            await appendAudit(tx, [
              audit("orders.order", "orders.order.hold_expired", id, { status: "cancelled" }),
            ]);
            return 1;
          },
        );
      } catch (err) {
        failedOrders.push(id);
        fail("expire-orders", tenantId, err, { order_id: id });
      }
    }
    if (due.rows.length < BATCH) break;
  }

  let quotes = 0;
  for (;;) {
    // Index: quotes_expiry_idx (partial, by valid_until); the scan stops at BATCH rows, grouped by tenant here.
    const due = await scan.query<{ tenant_id: string }>(
      `select tenant_id from orders.quotes
        where status in ${OPEN_QUOTE} and valid_until < $1::date and not (tenant_id = any($3::uuid[]))
        order by valid_until limit $2`,
      [today(now), BATCH, failedTenants],
    );
    for (const tenantId of group(due.rows).keys()) {
      try {
        quotes += await withTenantTx(
          scan,
          { tenantId, userId: SYSTEM_ACTOR, requestId: "job-expire-quotes" },
          async (tx) => {
            const r = await tx.query<{ id: string; quote_no: string }>(
              `update orders.quotes set status = 'expired', version = version + 1, updated_at = $2
                where tenant_id = $1 and status in ${OPEN_QUOTE} and valid_until < $3::date
                returning id, quote_no::text as quote_no`,
              [tenantId, now, today(now)],
            );
            await appendAudit(
              tx,
              r.rows.map((q) =>
                audit("orders.quote", "orders.quote.expired", q.id, {
                  status: "expired",
                  quoteNo: Number(q.quote_no),
                }),
              ),
            );
            return r.rows.length;
          },
        );
      } catch (err) {
        failedTenants.push(tenantId);
        fail("expire-quotes", tenantId, err);
      }
    }
    if (due.rows.length < BATCH) break;
  }
  return orders + quotes;
}
