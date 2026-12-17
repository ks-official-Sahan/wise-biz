import { withTenantTx } from "@wise-biz/db";

import { issueUsageInvoice } from "./invoices.ts";
import { periodOf } from "./usage.ts";

import type pg from "pg";

export interface UsageInvoiceDeps {
  /** wb_worker pool: finds work through `billing.payg_usage_due` (ids only), writes in tenant transactions. */
  readonly pool: pg.Pool;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  readonly logger?: { error(obj: object, msg?: string): void };
}

const BATCH = 200;
const SYSTEM_ACTOR = "00000000-0000-7000-8000-000000000001";
const REQUEST = "job-billing-usage-invoice";

/** First day of the month before `now` (UTC): the closed period the monthly run bills. */
export function previousPeriod(now: Date): string {
  return periodOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString());
}

/**
 * Monthly pay-as-you-go run: one usage invoice per pay-as-you-go tenant for the month that just closed (ADR 0038).
 * Idempotent: discovery skips tenants already billed for the period, and each tenant is re-checked under its row lock
 * (issueUsageInvoice), so a re-run, a second worker or a crash-retry never issues a duplicate. Returns invoices issued.
 */
export async function runUsageInvoices(deps: UsageInvoiceDeps): Promise<number> {
  const now = deps.now();
  const period = previousPeriod(now);
  let issued = 0;
  for (;;) {
    // Index: inside the SECURITY DEFINER scan (see migration 0008).
    const due = await deps.pool.query<{ tenant_id: string }>(
      "select tenant_id from billing.payg_usage_due($1::date, $2)",
      [period, BATCH],
    );
    let progress = 0;
    for (const { tenant_id: tenantId } of due.rows) {
      try {
        const res = await withTenantTx(
          deps.pool,
          { tenantId, userId: SYSTEM_ACTOR, requestId: REQUEST },
          (tx) =>
            issueUsageInvoice(
              tx,
              {
                tenantId,
                now,
                ids: deps.ids,
                requestId: REQUEST,
                actor: { type: "system", id: SYSTEM_ACTOR },
              },
              period,
            ),
        );
        if (res !== null) {
          issued += 1;
          progress += 1;
        }
      } catch (err) {
        deps.logger?.error(
          { tenant_id: tenantId, err: err instanceof Error ? err.message : String(err) },
          "usage invoice failed; the next run retries it",
        );
      }
    }
    // A tenant whose usage prices to zero stays "due" (no invoice row): stop when a batch makes no progress.
    if (due.rows.length < BATCH || progress === 0) return issued;
  }
}
