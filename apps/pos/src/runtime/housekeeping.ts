import { SALE_RETENTION_MS } from "../features/returns/model/returns.ts";

import type { Outbox, Queryable } from "@wise-biz/sync";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Longer than the longest loyalty hold (pendingTtlMinutes, at most 30 days), which reads acked sales. */
export const OUTBOX_KEEP_MS = 31 * DAY_MS;
/** A till may run for weeks without a restart. */
export const HOUSEKEEP_MS = 6 * 60 * 60 * 1000;

const OPEN_SHIFTS = "SELECT id FROM local_shifts WHERE closed_at IS NULL";

/**
 * Keeps the till's database from growing for ever. Drops only what nothing reads any more: acknowledged commands past
 * the loyalty hold, scans and receipts the server is done with (never a pending one), and the sales, returns and cash
 * moves of closed shifts past the return window. Readers already treat a missing outbox row as sent.
 */
export async function housekeep(
  c: { db: Queryable; outbox: Pick<Outbox, "pruneAcked"> },
  now: number,
): Promise<void> {
  const notPending = (table: string) =>
    `NOT EXISTS (SELECT 1 FROM device_outbox o WHERE o.seq = ${table}.seq AND o.status = 'pending')`;
  await c.db.run(
    `DELETE FROM local_count_scans
      WHERE count_id NOT IN (SELECT entity_id FROM entities WHERE dataset = 'counts' AND entity = 'count')
        AND ${notPending("local_count_scans")}`,
  );
  await c.db.run(
    `DELETE FROM local_transfer_receipts
      WHERE transfer_id NOT IN (SELECT entity_id FROM entities WHERE dataset = 'transfers' AND entity = 'transfer')
        AND ${notPending("local_transfer_receipts")}`,
  );
  await c.outbox.pruneAcked(now - OUTBOX_KEEP_MS);

  const cutoff = now - SALE_RETENTION_MS;
  // The open shift's Z report reads its own sales, voids, returns and cash moves whatever their age.
  await c.db.run(
    `DELETE FROM local_sales WHERE completed_at < ? AND shift_id NOT IN (${OPEN_SHIFTS})
        AND (voided_shift_id IS NULL OR voided_shift_id NOT IN (${OPEN_SHIFTS}))`,
    [cutoff],
  );
  await c.db.run(
    `DELETE FROM local_returns WHERE occurred_at < ? AND shift_id NOT IN (${OPEN_SHIFTS})`,
    [cutoff],
  );
  await c.db.run(
    `DELETE FROM local_cash_movements WHERE at < ? AND shift_id NOT IN (${OPEN_SHIFTS})`,
    [cutoff],
  );
  await c.db.run("DELETE FROM local_shifts WHERE closed_at < ?", [cutoff]);
}
