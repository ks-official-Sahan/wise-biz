import type { QueryResultRow } from "pg";

/** What both a pool-client (consumer tx) and a TxHandle (withTenantTx) offer. */
export interface Q {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: QueryResultRow[]; rowCount: number | null }>;
}

export const USAGE_KEYS = ["sales.max_per_month", "terminal_days.max_per_month"] as const;
export type UsageKey = (typeof USAGE_KEYS)[number];

/** First day of the month of a `YYYY-MM-DD` business date (the branch-local day, so no time zone maths here). */
export const periodOf = (businessDate: string): string => `${businessDate.slice(0, 7)}-01`;

/** Month of `ms` in UTC. shortcut: UTC, not the tenant zone; a sale in the last hours of a month can land one period off. */
export const currentPeriod = (ms: number): string => periodOf(new Date(ms).toISOString());

const COUNT = `insert into billing.usage_counters (tenant_id, key, period, used) values ($1, $2, $3, 1)
  on conflict (tenant_id, key, period) do update set used = billing.usage_counters.used + 1`;

/**
 * Count one unit once. `ref` is the dedupe identity (a sale id, or terminal + business date); a repeat is a no-op, so
 * the second shift on one terminal in one day does not add a terminal-day, and a replayed event never double counts.
 * Index: usage_seen_pkey (tenant_id, ref); usage_counters_pkey (tenant_id, key, period). Tx and tenant scope: the caller's.
 */
export async function countOnce(
  q: Q,
  tenantId: string,
  key: UsageKey,
  ref: string,
  businessDate: string,
): Promise<boolean> {
  const seen = await q.query(
    "insert into billing.usage_seen (tenant_id, ref) values ($1, $2) on conflict do nothing",
    [tenantId, ref],
  );
  if (seen.rowCount === 0) return false;
  await q.query(COUNT, [tenantId, key, periodOf(businessDate)]);
  return true;
}

/** This period's counters for the tenant, zero-filled, in one indexed read (usage_counters_pkey). */
export async function readUsage(
  q: Q,
  tenantId: string,
  period: string,
): Promise<Map<UsageKey, number>> {
  const r = await q.query(
    "select key, used from billing.usage_counters where tenant_id = $1 and period = $2",
    [tenantId, period],
  );
  const out = new Map<UsageKey, number>(USAGE_KEYS.map((k) => [k, 0]));
  for (const row of r.rows) out.set(row.key as UsageKey, Number(row.used));
  return out;
}
