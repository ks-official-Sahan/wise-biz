import { createHash } from "node:crypto";

import { LOYALTY_TOPIC, TierChangedV1 } from "@wise-biz/contracts";
import { uuidv7 } from "@wise-biz/ids";

import { expiryNeed, tierFor } from "./domain/index.ts";
import { expiryInputs, post } from "./ledger.ts";

import type { ExpiryInput, Tier } from "./domain/index.ts";
import type { AccountState, LedgerEntry } from "./ledger.ts";
import type { OutboxEvent, TxHandle } from "@wise-biz/db";

/** Shared by the event consumer, the settlement code and the worker jobs: one tenant transaction plus its outbox. */
export interface Settings {
  enabled: boolean;
  currency: string;
  earnMinorPerPoint: number;
  pointValueMinor: number;
  expiryMonths: number | null;
  offlineCapBps: number;
  offlineCapMaxMinor: number | null;
  pendingTtlMinutes: number;
  operatorPointsEnabled: boolean;
  operatorMinorPerPoint: number;
  upsellLineThreshold: number;
  upsellBonusPoints: number;
  lowVoidBonusPoints: number;
  lowVoidMaxBps: number;
}
export interface Ctx {
  readonly q: TxHandle;
  readonly tenantId: string;
  readonly correlationId: string;
  readonly out: OutboxEvent[];
  readonly tiers: readonly (Tier & { readonly name: string })[];
}
export interface Account {
  status: "active" | "closed";
  balance: number;
  lifetimeEarned: number;
  tierId: string | null;
  version: number;
  /** Carried part of a point, in money minor units (change to points, ADR 0037). */
  pendingMinor: number;
}

const lockSql = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const lockSale = (c: Ctx, saleId: string) =>
  c.q.query(lockSql, [`loyalty:sale:${c.tenantId}:${saleId}`]);
/** Serializes every writer of one customer's account (earn, redeem, reversal, expiry, erase), even before the row exists. */
export const lockCustomer = (q: TxHandle, tenantId: string, customerId: string) =>
  q.query(lockSql, [`loyalty:customer:${tenantId}:${customerId}`]);

/** Locks every distinct customer once, in sorted order: the one order all writers share, so none can deadlock. */
export async function lockCustomers(
  q: TxHandle,
  tenantId: string,
  ids: readonly (string | null)[],
): Promise<void> {
  for (const id of [...new Set(ids)].sort()) if (id !== null) await lockCustomer(q, tenantId, id);
}

/** The customer a (possibly merged-away) id now belongs to: one primary-key lookup. Chains are collapsed on write. */
export async function resolveCustomer(
  q: TxHandle,
  tenantId: string,
  customerId: string,
): Promise<string> {
  const r = await q.query<{ target_id: string }>(
    "select target_id from loyalty.customer_aliases where tenant_id = $1 and source_id = $2",
    [tenantId, customerId],
  );
  return r.rows[0]?.target_id ?? customerId;
}

/**
 * Resolves the alias, then locks the old id, the new id and `also` in sorted order (the one order every writer uses, so a
 * caller that will need other customers asks for them here) and resolves again: a merge that committed while we waited
 * is seen, so a write never lands on a closed source. Returns the id to write to.
 */
export async function resolveLocked(
  q: TxHandle,
  tenantId: string,
  customerId: string,
  also: readonly (string | null)[] = [],
): Promise<string> {
  let target = await resolveCustomer(q, tenantId, customerId);
  for (;;) {
    await lockCustomers(q, tenantId, [customerId, target, ...also]);
    const again = await resolveCustomer(q, tenantId, customerId);
    if (again === target) return target;
    target = again;
  }
}

export async function loadTiers(q: TxHandle, tenantId: string): Promise<Ctx["tiers"]> {
  const r = await q.query<{ id: string; name: string; rank: number; min: string; bps: number }>(
    `select id, name, rank, min_lifetime_points::text as min, multiplier_bps as bps
       from loyalty.tiers where tenant_id = $1`,
    [tenantId],
  );
  return r.rows.map((t) => ({
    id: t.id,
    name: t.name,
    rank: t.rank,
    minLifetimePoints: Number(t.min),
    multiplierBps: t.bps,
  }));
}

export async function loadSettings(q: TxHandle, tenantId: string): Promise<Settings | null> {
  const r = await q.query<{
    enabled: boolean;
    currency: string;
    earn: number;
    value: number;
    months: number | null;
    bps: number;
    max: string | null;
    ttl: number;
    op: boolean;
    opm: number;
    ut: number;
    ub: number;
    lb: number;
    lm: number;
  }>(
    `select enabled, currency, earn_minor_per_point as earn, point_value_minor as value, expiry_months as months,
            offline_cap_bps as bps, offline_cap_max_minor::text as max, pending_ttl_minutes as ttl,
            operator_points_enabled as op, operator_minor_per_point as opm, upsell_line_threshold as ut,
            upsell_bonus_points as ub, low_void_bonus_points as lb, low_void_max_bps as lm
       from loyalty.settings where tenant_id = $1`,
    [tenantId],
  );
  const s = r.rows[0];
  return s === undefined
    ? null
    : {
        enabled: s.enabled,
        currency: s.currency,
        earnMinorPerPoint: s.earn,
        pointValueMinor: s.value,
        expiryMonths: s.months,
        offlineCapBps: s.bps,
        offlineCapMaxMinor: s.max === null ? null : Number(s.max),
        pendingTtlMinutes: s.ttl,
        operatorPointsEnabled: s.op,
        operatorMinorPerPoint: s.opm,
        upsellLineThreshold: s.ut,
        upsellBonusPoints: s.ub,
        lowVoidBonusPoints: s.lb,
        lowVoidMaxBps: s.lm,
      };
}

export async function loadAccount(
  q: TxHandle,
  tenantId: string,
  customerId: string,
  forUpdate = false,
): Promise<Account | null> {
  const r = await q.query<{
    status: "active" | "closed";
    balance: string;
    lifetime: string;
    tier: string | null;
    version: number;
    pending: string;
  }>(
    `select status, balance::text, lifetime_earned::text as lifetime, tier_id as tier, version,
       pending_minor::text as pending
       from loyalty.accounts where tenant_id = $1 and customer_id = $2${forUpdate ? " for update" : ""}`,
    [tenantId, customerId],
  );
  const a = r.rows[0];
  return a === undefined
    ? null
    : {
        status: a.status,
        balance: Number(a.balance),
        lifetimeEarned: Number(a.lifetime),
        tierId: a.tier,
        version: a.version,
        pendingMinor: Number(a.pending),
      };
}

/** Expiry date of a credit earned (or restored) at `at`; null when the program never expires points. */
export function expiryFor(settings: Settings | null, at: Date): Date | null {
  if (settings?.expiryMonths == null) return null;
  // Clamp the day to the target month's length (Jan 31 + 1 month -> Feb 28/29), never overflow into the next month.
  const month = at.getUTCMonth() + settings.expiryMonths;
  const lastDay = new Date(Date.UTC(at.getUTCFullYear(), month + 1, 0)).getUTCDate();
  const e = new Date(
    Date.UTC(
      at.getUTCFullYear(),
      month,
      Math.min(at.getUTCDate(), lastDay),
      at.getUTCHours(),
      at.getUTCMinutes(),
      at.getUTCSeconds(),
    ),
  );
  // A back-dated credit (late offline sync) lapses at posting time, never in the past: the sweep only looks forward.
  const now = new Date();
  return e < now ? now : e;
}

interface EventDef {
  type: string;
  version: number;
  parse(v: unknown): { id: string };
}

export function loyaltyEvent(
  def: EventDef,
  base: {
    tenantId: string;
    correlationId: string;
    source: string;
    actor: { type: "user" | "system"; id: string };
    eventId: string;
  },
  customerId: string,
  data: unknown,
  at: Date,
): OutboxEvent {
  const e = def.parse({
    id: base.eventId,
    type: def.type,
    version: def.version,
    source: base.source,
    tenantId: base.tenantId,
    subject: customerId,
    time: at.toISOString(),
    correlationId: base.correlationId,
    actor: base.actor,
    data,
  });
  return {
    id: e.id,
    topic: LOYALTY_TOPIC,
    key: `${base.tenantId}:${customerId}`,
    type: def.type,
    version: def.version,
    payload: e,
  };
}

export function emit(c: Ctx, def: EventDef, customerId: string, data: unknown, at: Date): void {
  c.out.push(
    loyaltyEvent(
      def,
      {
        tenantId: c.tenantId,
        correlationId: c.correlationId,
        source: "workers/loyalty",
        actor: { type: "system", id: "loyalty.earn" },
        eventId: uuidv7(),
      },
      customerId,
      data,
      at,
    ),
  );
}

export const view = (a: AccountState) => ({ balanceAfter: a.balance, accountVersion: a.version });

/** Tiers derive from lifetime_earned: persist and announce a change after any earn or reversal. */
export async function syncTier(
  c: Ctx,
  a: AccountState,
  storedTierId: string | null,
): Promise<void> {
  const to = tierFor(a.lifetimeEarned, c.tiers)?.id ?? null;
  if (to === storedTierId) return;
  await c.q.query(
    "update loyalty.accounts set tier_id = $3 where tenant_id = $1 and customer_id = $2",
    [c.tenantId, a.customerId, to],
  );
  emit(
    c,
    TierChangedV1,
    a.customerId,
    {
      customerId: a.customerId,
      fromTierId: storedTierId,
      toTierId: to,
      lifetimeEarned: a.lifetimeEarned,
      ...view(a),
    },
    new Date(),
  );
}

export const postEntries = (c: Ctx, entries: LedgerEntry[]) => post(c.q, c.tenantId, entries);

/**
 * Identity of an expire entry: customer + the cumulative expired total it brings the account to (X_prior + need).
 * Under the customer lock X_prior is exact, so a replayed computation of the same expiry gets the same id (the ledger's
 * replay key dedups it) and a later, larger expiry gets a new one, whatever the day.
 */
export function expireSourceId(customerId: string, watermark: number): string {
  const h = createHash("sha256")
    .update(`loyalty-expire:${customerId}:${String(watermark)}`)
    .digest("hex");
  const variant = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-${variant}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/** The expire entry owed for these inputs (expiryNeed), or null. The sweep and pendingExpiry both build it here. */
export function expireEntry(
  customerId: string,
  i: ExpiryInput | undefined,
  now: Date,
): LedgerEntry | null {
  const need = i === undefined ? 0 : expiryNeed(i);
  return need > 0 && i !== undefined
    ? {
        id: uuidv7(),
        customerId,
        kind: "expire",
        points: -need,
        sourceType: "expiry",
        sourceId: expireSourceId(customerId, i.alreadyExpired + need),
        occurredAt: now,
      }
    : null;
}

/**
 * The expire entry owed to a customer right now, or null. Post it in the same transaction, before any
 * debit of the points: a debit grows C, so a debit posted alone would shrink the later sweep's need and resurrect
 * lapsed points. Shares the sweep's source id, so the replay guard dedups the two. Call under the customer lock.
 */
export async function pendingExpiry(
  q: TxHandle,
  tenantId: string,
  customerId: string,
  now: Date,
): Promise<LedgerEntry | null> {
  return expireEntry(
    customerId,
    (await expiryInputs(q, tenantId, [customerId], now)).get(customerId),
    now,
  );
}
