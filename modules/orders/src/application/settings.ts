import { stale } from "@wise-biz/module-kit";

import type { SettingsInputSchema, SettingsSchema } from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

export type Settings = z.infer<typeof SettingsSchema>;
type SettingsInput = z.infer<typeof SettingsInputSchema>;

/** What a business gets until it saves its own. */
export const DEFAULT_SETTINGS: Settings = {
  quoteValidDays: 14,
  reservationTtlMinutes: 60,
  layawayMinDepositBps: 2000,
  layawayCancelFeeBps: 1000,
  layawayMaxDays: 90,
  version: 0,
};

interface Row {
  quote_valid_days: number;
  reservation_ttl_minutes: number;
  layaway_min_deposit_bps: number;
  layaway_cancel_fee_bps: number;
  layaway_max_days: number;
  version: number;
}

export async function getSettings(tx: TxHandle, tenantId: string): Promise<Settings> {
  const r = await tx.query<Row>(
    `select quote_valid_days, reservation_ttl_minutes, layaway_min_deposit_bps, layaway_cancel_fee_bps,
            layaway_max_days, version from orders.settings where tenant_id = $1`,
    [tenantId],
  );
  const s = r.rows[0];
  if (s === undefined) return DEFAULT_SETTINGS;
  return {
    quoteValidDays: s.quote_valid_days,
    reservationTtlMinutes: s.reservation_ttl_minutes,
    layawayMinDepositBps: s.layaway_min_deposit_bps,
    layawayCancelFeeBps: s.layaway_cancel_fee_bps,
    layawayMaxDays: s.layaway_max_days,
    version: s.version,
  };
}

/** Replace settings if `ifMatch` is the current version: 0 inserts the first row, n bumps row n to n + 1. */
export async function putSettingsCommand(
  tx: TxHandle,
  ctx: CommandContext,
  ifMatch: number,
  b: SettingsInput,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const before = await getSettings(tx, tenantId);
  const values = [
    tenantId,
    b.quoteValidDays,
    b.reservationTtlMinutes,
    b.layawayMinDepositBps,
    b.layawayCancelFeeBps,
    b.layawayMaxDays,
    ctx.now,
  ];
  const r =
    ifMatch === 0
      ? await tx.query(
          `insert into orders.settings (tenant_id, quote_valid_days, reservation_ttl_minutes, layaway_min_deposit_bps,
             layaway_cancel_fee_bps, layaway_max_days, updated_at, version)
           values ($1, $2, $3, $4, $5, $6, $7, 1)
           on conflict (tenant_id) do nothing`,
          values,
        )
      : await tx.query(
          `update orders.settings set quote_valid_days = $2, reservation_ttl_minutes = $3,
             layaway_min_deposit_bps = $4, layaway_cancel_fee_bps = $5, layaway_max_days = $6,
             updated_at = $7, version = version + 1
           where tenant_id = $1 and version = $8`,
          [...values, ifMatch],
        );
  if (r.rowCount !== 1) throw stale();
  const after = { ...b, version: ifMatch + 1 };
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: "orders.settings.updated",
        entity: "orders.settings",
        entityId: tenantId,
        before,
        after,
      },
    ],
    noEvents: true,
  };
}
