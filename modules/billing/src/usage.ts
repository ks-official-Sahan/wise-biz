import type { QueryResultRow } from "pg";

/** What both a pool-client (consumer tx) and a TxHandle (withTenantTx) offer. */
export interface Q {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: QueryResultRow[]; rowCount: number | null }>;
}

export const USAGE_KEYS = ["sales", "terminal_days"] as const;
export type UsageKey = (typeof USAGE_KEYS)[number];

/**
 * The one period rule: first day of the UTC month of an ISO instant. The counter writer (event timestamp) and the quota
 * check (clock) both use it, so month edges agree. shortcut: month window only; a per-day window (api.public) needs a
 * day-granular period column.
 */
export const periodOf = (iso: string): string => `${iso.slice(0, 7)}-01`;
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
  at: string,
): Promise<boolean> {
  const seen = await q.query(
    "insert into billing.usage_seen (tenant_id, ref) values ($1, $2) on conflict do nothing",
    [tenantId, ref],
  );
  if (seen.rowCount === 0) return false;
  await q.query(COUNT, [tenantId, key, periodOf(at)]);
  return true;
}

/** This period's counters for the tenant, zero-filled, in one indexed read (usage_counters_pkey). */
export async function readUsage(
  q: Q,
  tenantId: string,
  period: string,
): Promise<Map<string, number>> {
  const r = await q.query(
    "select key, used from billing.usage_counters where tenant_id = $1 and period = $2",
    [tenantId, period],
  );
  const out = new Map<string, number>(USAGE_KEYS.map((k) => [k, 0]));
  for (const row of r.rows) out.set(String(row.key), Number(row.used));
  return out;
}
