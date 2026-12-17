import { DomainError } from "@wise-biz/errors";

import type { ModuleDeps } from "./types.ts";
import type { TxHandle } from "@wise-biz/db";

/**
 * Refuse with 402 LIMIT_REACHED when the tenant's plan cap for `key` (e.g. `terminals.max`) would be exceeded.
 * Call inside the command's tenant transaction, before the write.
 *
 * Takes a transaction-scoped advisory lock on (tenantId, key) first, so concurrent commands for one tenant and key
 * check one at a time and each sees the others' committed rows (the lock is released at commit or rollback). It locks
 * no table, so it works for any module's counter.
 *
 * `countFn` counts what the limit counts, in the same `tx`; it runs after the lock. `adding` is how many the command
 * adds (default 1: refuse when count + 1 > limit). Pass 0 for a move that adds nothing (suspended -> active, already
 * counted): refused only when the tenant is already over the cap. Limit null = unlimited; a negative number means the
 * same. No limit port is a wiring bug and fails closed.
 */
export async function requireWithinLimit(
  tx: TxHandle,
  deps: Pick<ModuleDeps, "entitlements">,
  tenantId: string,
  key: string,
  countFn: (tx: TxHandle) => Promise<number>,
  adding = 1,
): Promise<void> {
  const port = deps.entitlements;
  if (port === undefined) {
    throw new DomainError("INTERNAL", "limit declared but no entitlement limit port configured");
  }
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `limit:${tenantId}:${key}`,
  ]);
  const max = await port.limit(tenantId, key);
  if (max === null || max < 0) return;
  const used = await countFn(tx);
  if (used + adding > max) {
    const plans = await port.plansWith(tenantId, key, max);
    throw new DomainError(
      "LIMIT_REACHED",
      `Your plan allows ${String(max)} for "${key}" and ${String(used)} are in use. Upgrade your plan to add more.`,
      { details: { entitlement: { key, limit: max, plans } } },
    );
  }
}
