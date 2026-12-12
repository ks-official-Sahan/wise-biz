import { BarcodeRulesUpdatedV1 } from "../events.ts";

import { catalogEvent, stale } from "./shared.ts";

import type { BarcodeRulesDto, PutBarcodeRulesInput } from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";

/** EAN-13 minus the check digit. */
const BODY_DIGITS = 12;

export async function getBarcodeRules(tx: TxHandle, tenantId: string): Promise<BarcodeRulesDto> {
  const r = await tx.query<{ rules: BarcodeRulesDto["rules"]; version: number }>(
    "select rules, version from catalog.barcode_rules where tenant_id = $1",
    [tenantId],
  );
  return r.rows[0] ?? { rules: null, version: 0 };
}

/** Replaces the list. `version` is the one read: 0 inserts, otherwise it must still be current (409 if not). */
export async function putBarcodeRulesCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: PutBarcodeRulesInput,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const rules = b.rules.map((r) => ({
    prefix: r.prefix,
    itemDigits: r.itemDigits,
    valueDigits: BODY_DIGITS - r.prefix.length - r.itemDigits,
    kind: r.kind,
  }));
  const before = await getBarcodeRules(tx, tenantId);
  const r =
    b.version === 0
      ? await tx.query(
          `insert into catalog.barcode_rules (tenant_id, rules, updated_by) values ($1, $2, $3)
           on conflict (tenant_id) do nothing`,
          [tenantId, JSON.stringify(rules), ctx.userId],
        )
      : await tx.query(
          `update catalog.barcode_rules set rules = $2, version = version + 1, updated_at = now(), updated_by = $3
            where tenant_id = $1 and version = $4`,
          [tenantId, JSON.stringify(rules), ctx.userId, b.version],
        );
  if (r.rowCount !== 1) stale();
  const after = { rules, version: b.version + 1 };
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: "catalog.barcode_rules.updated",
        entity: "catalog.barcode_rules",
        entityId: tenantId,
        before,
        after,
      },
    ],
    events: [catalogEvent(BarcodeRulesUpdatedV1, ctx, "barcode_rules", after)],
  };
}
