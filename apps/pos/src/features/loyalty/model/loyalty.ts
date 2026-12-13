import { offlineCap } from "@wise-biz/contracts";
import { isUuidv7 } from "@wise-biz/ids";

import type { Queryable } from "@wise-biz/sync";

/** What a loyalty card or QR code encodes: `WBC1:<customerId>`. No PII, only the id. */
const PREFIX = "WBC1:";

export const cardCode = (customerId: string): string => `${PREFIX}${customerId}`;

/** The customer id in a scanned card code (scanner CR/LF tolerated), or undefined for anything else. */
export function parseCardCode(text: string): string | undefined {
  const t = text.trim();
  if (!t.startsWith(PREFIX)) return undefined;
  const id = t.slice(PREFIX.length);
  return isUuidv7(id) ? id : undefined;
}

export interface LoyaltyView {
  readonly enabled: boolean;
  readonly currency: string;
  readonly pointValueMinor: number;
  readonly balance: number;
  readonly pendingPoints: number;
  readonly capPoints: number;
}

interface Settings {
  enabled: boolean;
  currency: string;
  pointValueMinor: number;
  offlineCapBps: number;
  offlineCapMaxMinor: number | null;
  pendingTtlMinutes: number;
}

interface SaleBody {
  customerId?: string | null;
  tenders?: { kind: string; amountMinor: number }[];
}

const SETTINGS_SQL =
  "SELECT payload FROM entities WHERE dataset = 'loyalty' AND entity = 'settings' AND entity_id = 'settings'";

/** Whether change can be kept as points on a sale in `currency` (ADR 0037): loyalty synced, on, and in that currency. */
export async function keepsChange(db: Queryable, currency: string): Promise<boolean> {
  const r = await db.get<{ payload: string }>(SETTINGS_SQL);
  if (r === undefined) return false;
  const s = JSON.parse(r.payload) as Settings;
  return s.enabled && s.currency === currency && s.pointValueMinor > 0;
}

/**
 * The synced loyalty state for one customer: settings, balance and the points this device already redeemed that the
 * pulled balance may not show yet. Three reads, no per-row lookups. Undefined until settings have been pulled.
 */
export async function readLoyalty(
  db: Queryable,
  customerId: string,
  now: number,
): Promise<LoyaltyView | undefined> {
  const [settingsRow, accountRow] = await Promise.all([
    db.get<{ payload: string }>(SETTINGS_SQL),
    db.get<{ payload: string }>(
      "SELECT payload FROM entities WHERE dataset = 'loyalty' AND entity = 'account' AND entity_id = ?",
      [customerId],
    ),
  ]);
  if (settingsRow === undefined) return undefined;
  const s = JSON.parse(settingsRow.payload) as Settings;
  const balance =
    accountRow === undefined ? 0 : (JSON.parse(accountRow.payload) as { balance: number }).balance;

  // An acked sale's debit may not be pulled yet, so it counts until the TTL passes; rejected sales never count.
  // instr() only narrows the rows; the exact customer match is in JS.
  // Any outbox prune must keep acked rows for at least pendingTtlMinutes, or this undercounts.
  const rows = await db.all<{ body: string }>(
    `SELECT body FROM device_outbox
     WHERE type = 'complete_sale' AND instr(body, ?) > 0
       AND (status = 'pending' OR (status = 'acked' AND created_at >= ?))`,
    [customerId, now - s.pendingTtlMinutes * 60_000],
  );
  let pendingPoints = 0;
  for (const r of rows) {
    const body = JSON.parse(r.body) as SaleBody;
    if (body.customerId !== customerId) continue;
    for (const t of body.tenders ?? [])
      if (t.kind === "loyalty") pendingPoints += Math.ceil(t.amountMinor / s.pointValueMinor);
  }
  return {
    enabled: s.enabled,
    currency: s.currency,
    pointValueMinor: s.pointValueMinor,
    balance,
    pendingPoints,
    capPoints: offlineCap({
      bps: s.offlineCapBps,
      maxMinor: s.offlineCapMaxMinor,
      pointValueMinor: s.pointValueMinor,
      balance,
      pending: pendingPoints,
    }),
  };
}

export interface RedemptionInput {
  readonly customerId: string | null;
  readonly currency: string;
  readonly remainingMinor: number;
  readonly requestedPoints: number;
}

export type RedemptionPlan =
  | { readonly ok: true; readonly points: number; readonly amountMinor: number }
  | {
      readonly ok: false;
      readonly reason: "no_customer" | "disabled" | "currency" | "nothing" | "over_cap";
    };

/** Points to redeem now: within the offline cap, and never worth more than what is still owed. */
export function planRedemption(view: LoyaltyView | undefined, i: RedemptionInput): RedemptionPlan {
  if (i.customerId === null) return { ok: false, reason: "no_customer" };
  if (view?.enabled !== true) return { ok: false, reason: "disabled" };
  if (view.currency !== i.currency) return { ok: false, reason: "currency" };
  if (!Number.isInteger(i.requestedPoints) || i.requestedPoints <= 0)
    return { ok: false, reason: "nothing" };
  if (i.requestedPoints > view.capPoints) return { ok: false, reason: "over_cap" };
  const points = Math.min(i.requestedPoints, Math.floor(i.remainingMinor / view.pointValueMinor));
  if (points <= 0) return { ok: false, reason: "nothing" };
  return { ok: true, points, amountMinor: points * view.pointValueMinor };
}
