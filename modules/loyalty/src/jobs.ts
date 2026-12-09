import { PointsExpiredV1 } from "@wise-biz/contracts";
import { appendOutbox, withTenantTx } from "@wise-biz/db";

import {
  emit,
  expireEntry,
  loadSettings,
  lockCustomer,
  postEntries,
  resolveLocked,
  view,
} from "./ctx.ts";
import { expiryInputs } from "./ledger.ts";
import { restoreRedemption } from "./settlement.ts";

import type { Ctx } from "./ctx.ts";
import type { TxHandle } from "@wise-biz/db";
import type pg from "pg";

/** Loyalty jobs for the workers. The caller wraps each in a session advisory lock (inventory `exclusive`); both are idempotent. */
export interface JobDeps {
  /** wb_worker pool. */
  readonly pool: pg.Pool;
  readonly now: () => Date;
  /** Failure log. Defaults to one JSON line on stderr. Never receives customer data. */
  readonly logger?: JobLogger;
}
export interface JobLogger {
  error(obj: object, msg?: string): void;
}

const BATCH = 200;

const defaultLogger: JobLogger = {
  error: (obj, msg) => process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`),
};

/** A failing tenant is logged with its id and error message only, then the sweep moves on to the next tenant. */
function logTenantFailure(deps: JobDeps, job: string, tenantId: string, err: unknown): void {
  (deps.logger ?? defaultLogger).error(
    { job, tenant_id: tenantId, error: err instanceof Error ? err.message : String(err) },
    "loyalty sweep: tenant failed",
  );
}

const ctxFor = (tx: TxHandle, tenantId: string, job: string): Ctx => ({
  q: tx,
  tenantId,
  correlationId: `job-${job}`,
  out: [],
  tiers: [],
});

/**
 * Releases online redemptions whose sale never arrived within the tenant's pending_ttl_minutes: gives the points back
 * and records the outcome `abandoned`. Returns how many were released.
 */
export async function runAbandonSweep(deps: JobDeps): Promise<number> {
  let total = 0;
  // Tenants that failed this run: excluded from the scan so their rows cannot fill every batch and starve the rest.
  const failed: string[] = [];
  for (;;) {
    const now = deps.now();
    const due = await deps.pool.query<{ tenant_id: string; id: string; customer_id: string }>(
      `select r.tenant_id, r.id, r.customer_id from loyalty.redemptions r
         join loyalty.settings s on s.tenant_id = r.tenant_id
       where r.mode = 'online' and r.settled_at is null
         and r.created_at < $1::timestamptz - s.pending_ttl_minutes * interval '1 minute'
         and not (r.tenant_id = any($3::uuid[]))
       order by r.created_at limit $2`,
      [now.toISOString(), BATCH, failed],
    );
    const byTenant = new Map<string, { id: string; customer_id: string }[]>();
    for (const r of due.rows) byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), r]);
    for (const [tenantId, rows] of byTenant) {
      try {
        total += await withTenantTx(
          deps.pool,
          { tenantId, requestId: "job-abandon" },
          async (tx) => {
            const c = ctxFor(tx, tenantId, "abandon");
            const settings = await loadSettings(tx, tenantId);
            let n = 0;
            for (const r of [...rows].sort((x, y) => x.customer_id.localeCompare(y.customer_id))) {
              const ownerId = await resolveLocked(tx, tenantId, r.customer_id);
              // Re-check under the customer lock: a sale may have settled it since the scan.
              const open = await tx.query<{ sale_id: string }>(
                `select sale_id from loyalty.redemptions
               where tenant_id = $1 and id = $2 and settled_at is null for update`,
                [tenantId, r.id],
              );
              const saleId = open.rows[0]?.sale_id;
              if (saleId === undefined) continue;
              await restoreRedemption(
                c,
                {
                  id: r.id,
                  customerId: r.customer_id,
                  ownerId,
                  saleId,
                },
                "abandoned",
                now,
                settings,
              );
              n++;
            }
            await appendOutbox(tx, c.out);
            return n;
          },
        );
      } catch (err) {
        failed.push(tenantId);
        logTenantFailure(deps, "abandon", tenantId, err);
      }
    }
    if (due.rows.length < BATCH) return total;
  }
}

/**
 * Expires points: for each customer with a credit that lapsed since the tenant's watermark, writes one negative
 * `expire` row of expiryNeed (see domain/expiry.ts). The watermark moves to the start of the current UTC day, so a
 * credit that lapses later the same day is considered again. The source id is keyed on the cumulative expired total,
 * so a replay of the same expiry is a no-op while a newly lapsed credit posts at once. Returns how many customers lost
 * points.
 */
export async function runExpirySweep(deps: JobDeps): Promise<number> {
  const tenants = await deps.pool.query<{ tenant_id: string; since: Date | null }>(
    `select tenant_id, expiry_swept_at as since from loyalty.settings
     where enabled and expiry_months is not null order by tenant_id`,
  );
  let expired = 0;
  for (const t of tenants.rows) {
    try {
      const now = deps.now();
      let after = "00000000-0000-0000-0000-000000000000";
      for (;;) {
        const n = await withTenantTx(
          deps.pool,
          { tenantId: t.tenant_id, requestId: "job-expiry" },
          async (tx) => {
            const cand = await tx.query<{ customer_id: string }>(
              `select distinct customer_id from loyalty.points_ledger
           where tenant_id = $1 and points > 0 and expires_at is not null
             and expires_at >= $2::timestamptz and expires_at <= $3::timestamptz and customer_id > $4
           order by customer_id limit $5`,
              [
                t.tenant_id,
                (t.since ?? new Date(0)).toISOString(),
                now.toISOString(),
                after,
                BATCH,
              ],
            );
            const ids = cand.rows.map((r) => r.customer_id);
            if (ids.length === 0) return { seen: 0, lost: 0, last: after };
            for (const id of ids) await lockCustomer(tx, t.tenant_id, id);
            const inputs = await expiryInputs(tx, t.tenant_id, ids, now);
            const c = ctxFor(tx, t.tenant_id, "expiry");
            const entries = ids.flatMap((customerId) => {
              const e = expireEntry(customerId, inputs.get(customerId), now);
              return e === null ? [] : [e];
            });
            const posted = await postEntries(c, entries);
            for (const a of posted.accounts) {
              const e = entries.find((x) => x.customerId === a.customerId);
              if (e !== undefined && posted.inserted.includes(e.id))
                emit(
                  c,
                  PointsExpiredV1,
                  a.customerId,
                  { customerId: a.customerId, points: e.points, ...view(a) },
                  now,
                );
            }
            await tx.query(
              `update loyalty.accounts set expiry_checked_at = $3 where tenant_id = $1 and customer_id = any($2::uuid[])`,
              [t.tenant_id, ids, now.toISOString()],
            );
            await appendOutbox(tx, c.out);
            return {
              seen: ids.length,
              lost: posted.inserted.length,
              last: ids[ids.length - 1] ?? after,
            };
          },
        );
        expired += n.lost;
        after = n.last;
        if (n.seen < BATCH) break;
      }
      const dayStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      );
      await withTenantTx(deps.pool, { tenantId: t.tenant_id, requestId: "job-expiry" }, (tx) =>
        tx.query(
          `update loyalty.settings set expiry_swept_at = greatest(coalesce(expiry_swept_at, $2::timestamptz), $2::timestamptz)
         where tenant_id = $1`,
          [t.tenant_id, dayStart.toISOString()],
        ),
      );
    } catch (err) {
      logTenantFailure(deps, "expiry", t.tenant_id, err);
    }
  }
  return expired;
}
