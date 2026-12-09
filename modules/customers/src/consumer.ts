import { z } from "zod";

import { lockStats } from "./application/stats.ts";

import type { TxHandle } from "@wise-biz/db";
import type { PoolClient } from "pg";

export const CUSTOMER_STATS_CONSUMER = "customers.stats";

const EVENTS = ["sales.sale.completed@v1", "sales.sale.voided@v1"] as const;
const MAX_HOPS = 8;

// Tolerant readers of the producer events (consumer-driven: no import of the sales module).
const int = z.number().int().min(0);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const SaleCompleted = z.object({
  tenantId: uuid,
  data: z.object({
    saleId: uuid,
    customerId: uuid.nullish(),
    currency: z.string().min(1),
    completedAt: z.iso.datetime({ offset: true }),
    payableMinor: int,
  }),
});
const SaleVoided = z.object({ tenantId: uuid, data: z.object({ saleId: uuid }) });

export interface CustomerStatsConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: { readonly type: string; readonly payload: unknown },
    ctx: {
      readonly client: PoolClient;
      readonly logger?: { info(obj: object, msg?: string): void };
    },
  ) => Promise<void>;
}

/**
 * Follows merged_into (merges can chain: A into B, later B into C) to the live customer, taking the stats lock on every
 * hop, then returns it. null: unknown, erased, or a chain longer than MAX_HOPS. Index: PK (tenant_id, id).
 */
async function resolveLocked(tx: TxHandle, tenantId: string, id: string): Promise<string | null> {
  let cur = id;
  for (let i = 0; i < MAX_HOPS; i++) {
    await lockStats(tx, tenantId, cur);
    const r = await tx.query<{ merged_into: string | null; erased_at: Date | null }>(
      "select merged_into, erased_at from customers.customers where tenant_id = $1 and id = $2",
      [tenantId, cur],
    );
    const row = r.rows[0];
    if (row?.erased_at !== null) return null; // unknown or erased
    if (row.merged_into === null) return cur;
    cur = row.merged_into;
  }
  return null;
}

/**
 * RFM projection (ADR 0029 item 5). stat_sales is the idempotency key: a replayed sale.completed finds its row and does
 * nothing; a void subtracts exactly once and never goes below zero. A void that beats its sale leaves a marker row, so
 * the sale that follows is not counted. last_sale_at is not rolled back by a void (no history to recompute it from).
 */
export function createCustomerStatsConsumer(): CustomerStatsConsumer {
  return {
    name: CUSTOMER_STATS_CONSUMER,
    events: EVENTS,
    maxAttempts: 8,
    handle: async (event, ctx) => {
      const tx = ctx.client as unknown as TxHandle;
      if (event.type === "sales.sale.completed") {
        const { tenantId, data: d } = SaleCompleted.parse(event.payload);
        if (d.customerId == null) return;
        const first = await tx.query(
          `insert into customers.stat_sales (tenant_id, sale_id, customer_id, payable_minor, currency, applied)
           values ($1, $2, $3, $4, $5, true) on conflict do nothing returning sale_id`,
          [tenantId, d.saleId, d.customerId, d.payableMinor, d.currency],
        );
        if (first.rowCount === 0) return; // replay, or voided before it landed
        const owner = await resolveLocked(tx, tenantId, d.customerId);
        const counted =
          owner === null
            ? 0
            : (
                await tx.query(
                  `insert into customers.customer_stats
                     (tenant_id, customer_id, last_sale_at, sale_count, monetary_minor, currency, updated_at)
                   values ($1, $2, $3, 1, $4, $5, now())
                   on conflict (tenant_id, customer_id) do update set
                     last_sale_at = greatest(customer_stats.last_sale_at, excluded.last_sale_at),
                     sale_count = customer_stats.sale_count + 1,
                     monetary_minor = customer_stats.monetary_minor + excluded.monetary_minor,
                     updated_at = now()
                   where customer_stats.currency = excluded.currency
                   returning customer_id`,
                  [tenantId, owner, d.completedAt, d.payableMinor, d.currency],
                )
              ).rowCount;
        if (counted === 0) {
          await tx.query(
            "update customers.stat_sales set applied = false where tenant_id = $1 and sale_id = $2",
            [tenantId, d.saleId],
          );
          if (owner !== null)
            ctx.logger?.info({ tenant_id: tenantId, skipped: 1 }, "stats: currency mismatch");
        }
        return;
      }
      const { tenantId, data: v } = SaleVoided.parse(event.payload);
      const marker = await tx.query(
        `insert into customers.stat_sales (tenant_id, sale_id, customer_id, payable_minor, applied, voided_at)
         values ($1, $2, null, 0, false, now()) on conflict do nothing returning sale_id`,
        [tenantId, v.saleId],
      );
      if (marker.rowCount !== 0) return;
      const row = await tx.query<{
        customer_id: string | null;
        payable_minor: string;
        currency: string | null;
      }>(
        `update customers.stat_sales set voided_at = now()
          where tenant_id = $1 and sale_id = $2 and voided_at is null and applied
          returning customer_id, payable_minor, currency`,
        [tenantId, v.saleId],
      );
      const s = row.rows[0];
      if (s?.customer_id == null) return;
      const owner = await resolveLocked(tx, tenantId, s.customer_id);
      if (owner === null) return;
      await tx.query(
        `update customers.customer_stats set sale_count = greatest(sale_count - 1, 0),
           monetary_minor = greatest(monetary_minor - case when currency = $4 then $3 else 0 end, 0),
           updated_at = now()
          where tenant_id = $1 and customer_id = $2`,
        [tenantId, owner, s.payable_minor, s.currency],
      );
    },
  };
}
