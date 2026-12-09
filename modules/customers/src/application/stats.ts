import type { TxHandle } from "@wise-biz/db";

/**
 * Serialises the stats writers for one customer: the stats consumer (wb_worker) and merge (wb_app) both take it, so a
 * sale cannot land on a customer that a concurrent merge just folded away. Held to the end of the transaction.
 */
export const lockStats = async (tx: TxHandle, tenantId: string, customerId: string) => {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `customers.stats|${tenantId}|${customerId}`,
  ]);
};

/** Merge: the source's RFM row folds into the target's and is deleted. Caller holds both stats locks. */
export async function foldStats(
  tx: TxHandle,
  tenantId: string,
  srcId: string,
  dstId: string,
  now: Date,
): Promise<void> {
  const src = await tx.query<{
    last_sale_at: Date;
    sale_count: number;
    monetary_minor: string;
    currency: string;
  }>(
    `delete from customers.customer_stats where tenant_id = $1 and customer_id = $2
     returning last_sale_at, sale_count, monetary_minor, currency`,
    [tenantId, srcId],
  );
  const s = src.rows[0];
  if (s === undefined) return;
  // A differing currency keeps the target's money total (never mix currencies); counts and recency still fold.
  await tx.query(
    `insert into customers.customer_stats (tenant_id, customer_id, last_sale_at, sale_count, monetary_minor, currency, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (tenant_id, customer_id) do update set
       last_sale_at = greatest(customer_stats.last_sale_at, excluded.last_sale_at),
       sale_count = customer_stats.sale_count + excluded.sale_count,
       monetary_minor = customer_stats.monetary_minor
         + case when customer_stats.currency = excluded.currency then excluded.monetary_minor else 0 end,
       updated_at = excluded.updated_at`,
    [tenantId, dstId, s.last_sale_at, s.sale_count, s.monetary_minor, s.currency, now],
  );
}

/** Erase: the customer's behavioural rows go with them. Caller holds the customer lock. */
export async function eraseStats(tx: TxHandle, tenantId: string, id: string): Promise<void> {
  await lockStats(tx, tenantId, id);
  await tx.query("delete from customers.customer_stats where tenant_id = $1 and customer_id = $2", [
    tenantId,
    id,
  ]);
  await tx.query(
    "update customers.stat_sales set customer_id = null where tenant_id = $1 and customer_id = $2",
    [tenantId, id],
  );
}
