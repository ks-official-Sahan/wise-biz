import type { TxHandle } from "@wise-biz/db";

/**
 * Display names by variant id for documents other modules render (orders' quote PDF). One query in the caller's
 * tenant transaction (RLS applies); an unknown id is left out. Index: variants_pkey.
 */
export async function variantNames(
  tx: TxHandle,
  tenantId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (ids.length === 0) return new Map();
  const r = await tx.query<{ id: string; name: string }>(
    "select id, name from catalog.variants where tenant_id = $1 and id = any($2::uuid[])",
    [tenantId, [...new Set(ids)]],
  );
  return new Map(r.rows.map((v) => [v.id, v.name]));
}
