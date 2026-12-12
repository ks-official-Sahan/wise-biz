import type { TxHandle } from "@wise-biz/db";

/**
 * Sales-owned evidence for inventory gap cases (P2-04b). Inventory declares the port shape (GapEvidencePorts); these
 * match it structurally so neither module imports the other, and apps/api wires them. Each read is bounded by the
 * case window and capped; `ref` carries ids only, never the free-text reason.
 */
export interface EvidenceQuery {
  locationId: string;
  variantIds: readonly string[];
  from: Date;
  to: Date;
}

export interface EvidenceItem {
  kind: string;
  locationId: string;
  variantId: string | null;
  occurredAt: Date;
  qty: string | null;
  actorId: string | null;
  ref: string;
}

/** Inventory keeps at most 200 events per case; one more per source is enough to mark it truncated. */
const LIMIT = 201;

interface Row {
  id: string;
  variant_id: string | null;
  occurred_at: Date;
  qty: string | null;
  actor_id: string | null;
}

const items = (kind: string, prefix: string, locationId: string, rows: Row[]): EvidenceItem[] =>
  rows.map((r) => ({
    kind,
    locationId,
    variantId: r.variant_id,
    occurredAt: r.occurred_at,
    qty: r.qty,
    actorId: r.actor_id,
    ref: `${prefix}/${r.id}`,
  }));

/** Voided sales that had a line of a case variant at the case location. */
export async function voidEvidence(
  tx: TxHandle,
  tenantId: string,
  q: EvidenceQuery,
): Promise<EvidenceItem[]> {
  const r = await tx.query<Row>(
    `select v.id, l.variant_id, v.occurred_at, l.qty::text as qty, v.operator_id as actor_id
       from sales.voids v
       join sales.sale_lines l on l.tenant_id = v.tenant_id and l.sale_id = v.sale_id
      where v.tenant_id = $1 and v.occurred_at between $2 and $3
        and l.location_id = $4 and l.variant_id = any($5::uuid[])
      order by v.occurred_at desc, v.id desc
      limit $6`,
    [tenantId, q.from, q.to, q.locationId, q.variantIds, LIMIT],
  );
  return items("void", "void", q.locationId, r.rows);
}

/** Returns taken without a receipt (no sale) that put a case variant back at the case location. */
export async function returnWithoutReceiptEvidence(
  tx: TxHandle,
  tenantId: string,
  q: EvidenceQuery,
): Promise<EvidenceItem[]> {
  const r = await tx.query<Row>(
    `select r.id, l.variant_id, r.occurred_at, l.qty::text as qty, r.operator_id as actor_id
       from sales.returns r
       join sales.return_lines l on l.tenant_id = r.tenant_id and l.return_id = r.id
      where r.tenant_id = $1 and r.sale_id is null and r.occurred_at between $2 and $3
        and l.location_id = $4 and l.variant_id = any($5::uuid[])
      order by r.occurred_at desc, r.id desc
      limit $6`,
    [tenantId, q.from, q.to, q.locationId, q.variantIds, LIMIT],
  );
  return items("return_without_receipt", "return", q.locationId, r.rows);
}

/** Sale lines of a case variant at the case location sold at an overridden price. */
export async function priceOverrideEvidence(
  tx: TxHandle,
  tenantId: string,
  q: EvidenceQuery,
): Promise<EvidenceItem[]> {
  const r = await tx.query<Row>(
    `select s.id, l.variant_id, s.completed_at as occurred_at, l.qty::text as qty, s.operator_id as actor_id
       from sales.sale_lines l
       join sales.sales s on s.tenant_id = l.tenant_id and s.id = l.sale_id
      where l.tenant_id = $1 and l.variant_id = any($5::uuid[]) and l.location_id = $4
        and l.price_source = 'override' and s.completed_at between $2 and $3
      order by s.completed_at desc, s.id desc
      limit $6`,
    [tenantId, q.from, q.to, q.locationId, q.variantIds, LIMIT],
  );
  return items("price_override", "sale", q.locationId, r.rows);
}

/**
 * Shifts at a branch that overlap the window, one item per shift, dated at the later of its opening and the window
 * start (so a shift opened before the window still lands inside it). The caller resolves the case location's branch.
 */
export async function shiftEvidence(
  tx: TxHandle,
  tenantId: string,
  q: { branchId: string; locationId: string; from: Date; to: Date },
): Promise<EvidenceItem[]> {
  const r = await tx.query<Row>(
    `select id, null::uuid as variant_id, greatest(opened_at, $2) as occurred_at, null::text as qty,
            opened_by as actor_id
       from sales.shifts
      where tenant_id = $1 and branch_id = $4 and opened_at <= $3
        and coalesce(closed_at, 'infinity'::timestamptz) >= $2
      order by opened_at desc, id desc
      limit $5`,
    [tenantId, q.from, q.to, q.branchId, LIMIT],
  );
  return items("shift", "shift", q.locationId, r.rows);
}
