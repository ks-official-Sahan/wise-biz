import { withTenantTx } from "@wise-biz/db";

import type { FieldCrypto } from "../crypto/index.ts";
import type pg from "pg";

/** Merges chain at most this deep before the lookup gives up (a cycle is impossible: FK + check, but stay bounded). */
const MAX_HOPS = 8;

/**
 * The customer's current email for a transactional message another module queued (orders' status emails). Follows
 * merged_into to the surviving record; null when that record has no email or was erased. Decrypted in process for
 * the send only: never stored or logged. Runs as wb_worker in a tenant transaction (column grants in 0004).
 * Index: customers_pkey per hop.
 */
export async function customerEmail(
  pool: pg.Pool,
  crypto: FieldCrypto,
  tenantId: string,
  customerId: string,
): Promise<string | null> {
  const row = await withTenantTx(
    pool,
    { tenantId, requestId: "job-customer-email" },
    async (tx) => {
      const r = await tx.query<{ id: string; email_enc: Buffer | null; erased_at: Date | null }>(
        `with recursive chain(id, merged_into, email_enc, erased_at, hops) as (
         select id, merged_into, email_enc, erased_at, 0 from customers.customers
          where tenant_id = $1 and id = $2
         union all
         select c.id, c.merged_into, c.email_enc, c.erased_at, chain.hops + 1
           from customers.customers c join chain on c.tenant_id = $1 and c.id = chain.merged_into
          where chain.hops < $3)
       select id, email_enc, erased_at from chain where merged_into is null`,
        [tenantId, customerId, MAX_HOPS],
      );
      return r.rows[0];
    },
  );
  const enc = row?.erased_at === null ? row.email_enc : null;
  return row === undefined || enc === null ? null : crypto.decrypt(tenantId, row.id, "email", enc);
}
