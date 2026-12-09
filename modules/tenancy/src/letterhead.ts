import type { TxHandle } from "@wise-biz/db";

export interface Letterhead {
  readonly businessName: string;
  /** null when the branch does not exist (or is not this tenant's). */
  readonly branchName: string | null;
}

/**
 * The names a document or customer email is signed with. Runs in the caller's tenant transaction (RLS applies);
 * wb_app and wb_worker may both call it (column grant in 0014). Index: tenants_pkey, branches_pkey.
 */
export async function letterhead(
  tx: TxHandle,
  tenantId: string,
  branchId: string,
): Promise<Letterhead> {
  const r = await tx.query<{ business: string; branch: string | null }>(
    `select t.name as business, b.name as branch from tenancy.tenants t
       left join tenancy.branches b on b.tenant_id = t.tenant_id and b.id = $2
      where t.tenant_id = $1`,
    [tenantId, branchId],
  );
  const row = r.rows[0];
  return { businessName: row?.business ?? "", branchName: row?.branch ?? null };
}
