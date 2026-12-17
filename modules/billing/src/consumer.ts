import { z } from "zod";

import { countOnce } from "./usage.ts";

import type { PoolClient } from "pg";

export const BILLING_USAGE_CONSUMER = "billing.usage";

const EVENTS = ["sales.sale.completed@v1", "sales.shift.opened@v1"] as const;

// businessDate (branch-local, from sales) identifies the terminal-day, so no time zone lookup; the UTC timestamp picks the period.
const Sale = z.object({
  tenantId: z.string().min(1),
  data: z.object({
    saleId: z.string().min(1),
    completedAt: z.iso.datetime(),
  }),
});
const Shift = z.object({
  tenantId: z.string().min(1),
  data: z.object({
    terminalId: z.string().min(1),
    openedAt: z.iso.datetime(),
    businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
});

/**
 * Meters sales and terminal-days from events. Idempotent twice over: the bus's processed-events row (per event id) and
 * usage_seen (per sale / per terminal-day), which also covers a replay after the relay pruned processed rows.
 * Runs in the consumer tx, which already carries app.tenant_id (packages/events/src/pg.ts).
 */
export function createBillingUsageConsumer() {
  return {
    name: BILLING_USAGE_CONSUMER,
    events: EVENTS,
    maxAttempts: 8,
    handle: async (
      event: { readonly type: string; readonly payload: unknown },
      ctx: { readonly client: PoolClient },
    ): Promise<void> => {
      if (event.type === "sales.sale.completed") {
        const e = Sale.parse(event.payload);
        await countOnce(
          ctx.client,
          e.tenantId,
          "sales",
          `sale:${e.data.saleId}`,
          e.data.completedAt,
        );
      } else if (event.type === "sales.shift.opened") {
        const e = Shift.parse(event.payload);
        const { terminalId, businessDate, openedAt } = e.data;
        await countOnce(
          ctx.client,
          e.tenantId,
          "terminal_days",
          `td:${terminalId}:${businessDate}`,
          openedAt,
        );
      }
    },
  };
}
