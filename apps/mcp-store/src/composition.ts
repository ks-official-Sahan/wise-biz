import { DomainError } from "@wise-biz/errors";

import type { TxHandle } from "@wise-biz/db";
import type { ToolContext } from "@wise-biz/mcp-core";
import type { RefsPort } from "@wise-biz/module-procurement";
import type { Permission } from "@wise-biz/policy";

/** As the console: these writes are tenant data, so a branch-limited member may not make them. */
export function requireTenantWide(
  can: ToolContext<TxHandle>["can"],
  permission: Permission,
  resource: { branchId?: string; amountMinor?: number } = {},
): void {
  if (!can(permission, resource)) throw new DomainError("NOT_FOUND", "Not found");
}

async function live(tx: TxHandle, sql: string, tenantId: string, id: string): Promise<boolean> {
  return (await tx.query(sql, [tenantId, id])).rowCount === 1;
}

/**
 * Cross-module reference checks, wired at the composition root exactly as apps/api/src/procurement-ports.ts does (apps
 * cannot import each other). Every query is on the primary key.
 */
export const refs = {
  branchExists: (tx, tenantId, branchId) =>
    live(
      tx,
      "select 1 from tenancy.branches where tenant_id = $1 and id = $2 and archived_at is null",
      tenantId,
      branchId,
    ),
  locationExists: (tx, tenantId, locationId) =>
    live(
      tx,
      "select 1 from tenancy.locations where tenant_id = $1 and id = $2 and archived_at is null",
      tenantId,
      locationId,
    ),
  variantsExist: async (tx, tenantId, variantIds) => {
    const r = await tx.query<{ variant_id: string }>(
      `select variant_id from inventory.variant_facts
        where tenant_id = $1 and variant_id = any($2::uuid[]) and archived = false`,
      [tenantId, [...variantIds]],
    );
    return new Set(r.rows.map((x) => x.variant_id));
  },
} satisfies RefsPort;
