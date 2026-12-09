import { one } from "./shared.ts";

import type { SettingsSchema } from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

export type Settings = z.infer<typeof SettingsSchema>;

/** What a business gets until it saves its own. */
export const DEFAULT_SETTINGS: Settings = {
  quoteValidDays: 14,
  reservationTtlMinutes: 60,
  layawayMinDepositBps: 2000,
  layawayCancelFeeBps: 1000,
  layawayMaxDays: 90,
};

interface Row {
  quote_valid_days: number;
  reservation_ttl_minutes: number;
  layaway_min_deposit_bps: number;
  layaway_cancel_fee_bps: number;
  layaway_max_days: number;
}

export async function getSettings(tx: TxHandle, tenantId: string): Promise<Settings> {
  const r = await tx.query<Row>(
    `select quote_valid_days, reservation_ttl_minutes, layaway_min_deposit_bps, layaway_cancel_fee_bps,
            layaway_max_days from orders.settings where tenant_id = $1`,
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
  };
}

export async function putSettingsCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: Settings,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const before = await getSettings(tx, tenantId);
  one(
    (
      await tx.query(
        `insert into orders.settings (tenant_id, quote_valid_days, reservation_ttl_minutes, layaway_min_deposit_bps,
           layaway_cancel_fee_bps, layaway_max_days, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (tenant_id) do update set quote_valid_days = excluded.quote_valid_days,
           reservation_ttl_minutes = excluded.reservation_ttl_minutes,
           layaway_min_deposit_bps = excluded.layaway_min_deposit_bps,
           layaway_cancel_fee_bps = excluded.layaway_cancel_fee_bps,
           layaway_max_days = excluded.layaway_max_days, updated_at = excluded.updated_at
         returning 1`,
        [
          tenantId,
          b.quoteValidDays,
          b.reservationTtlMinutes,
          b.layawayMinDepositBps,
          b.layawayCancelFeeBps,
          b.layawayMaxDays,
          ctx.now,
        ],
      )
    ).rows,
  );
  return {
    status: 200,
    body: b,
    audit: [
      {
        action: "orders.settings.updated",
        entity: "orders.settings",
        entityId: tenantId,
        before,
        after: b,
      },
    ],
    noEvents: true,
  };
}
