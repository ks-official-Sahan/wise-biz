import { DomainError } from "@wise-biz/errors";

import { loadAccount, resolveCustomer } from "../ctx.ts";
import { operatorScore, rankRows } from "../domain/index.ts";
import { OPERATOR_DEFAULTS } from "../schemas.ts";

import type { TxHandle } from "@wise-biz/db";

/** Keyset cursor over (timestamp text, id): base64url of "<key>|<id>". A forged cursor is a 422, never SQL. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// timestamptz::text, e.g. "2025-01-01 00:00:00.123456+00": microseconds survive, a JS Date would lose them.
const TS_RE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?[+-]\d\d(:\d\d)?$/;

const encodeCursor = (key: string, id: string) =>
  Buffer.from(`${key}|${id}`, "utf8").toString("base64url");

function decodeCursor(cursor: string): { key: string; id: string } {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const cut = text.lastIndexOf("|");
  const key = text.slice(0, cut);
  const id = text.slice(cut + 1);
  if (cut < 0 || !UUID_RE.test(id) || !TS_RE.test(key)) {
    throw new DomainError("VALIDATION_FAILED", "invalid request", {
      fieldErrors: [{ path: "after", message: "invalid cursor" }],
    });
  }
  return { key, id };
}

function paged<T extends { sort_key: string; id: string }, O>(
  rows: readonly T[],
  limit: number,
  map: (r: T) => O,
) {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items: items.map(map),
    nextCursor: rows.length > limit && last ? encodeCursor(last.sort_key, last.id) : null,
  };
}

export async function getAccount(tx: TxHandle, tenantId: string, requested: string) {
  // A merged-away id answers with the target's account (customerId says whose).
  const customerId = await resolveCustomer(tx, tenantId, requested);
  const a = await loadAccount(tx, tenantId, customerId);
  // No account yet: the customer simply has no points.
  return a === null
    ? { customerId, status: "active", balance: 0, lifetimeEarned: 0, tierId: null, version: 0 }
    : {
        customerId,
        status: a.status,
        balance: a.balance,
        lifetimeEarned: a.lifetimeEarned,
        tierId: a.tierId,
        version: a.version,
      };
}

/** Index: points_ledger_customer_idx (tenant_id, customer_id, occurred_at desc, id desc): both order keys, no sort. */
export function ledgerPageQuery(
  tenantId: string,
  customerId: string,
  q: { limit: number; after?: string | undefined },
) {
  const params: unknown[] = [tenantId, customerId];
  let keyset = "";
  if (q.after !== undefined) {
    const c = decodeCursor(q.after);
    params.push(c.key, c.id);
    keyset = "and (occurred_at, id) < ($3::timestamptz, $4::uuid)";
  }
  params.push(q.limit + 1);
  const text = `select id, entry_kind, points::text as points, source_type, source_id, occurred_at, expires_at,
      occurred_at::text as sort_key
    from loyalty.points_ledger where tenant_id = $1 and customer_id = $2 ${keyset}
    order by occurred_at desc, id desc limit $${String(params.length)}`;
  return { text, params };
}

interface LedgerRow {
  id: string;
  entry_kind: string;
  points: string;
  source_type: string;
  source_id: string;
  occurred_at: Date;
  expires_at: Date | null;
  sort_key: string;
}

export async function listLedger(
  tx: TxHandle,
  tenantId: string,
  customerId: string,
  q: { limit: number; after?: string | undefined },
) {
  const { text, params } = ledgerPageQuery(tenantId, customerId, q);
  const r = await tx.query<LedgerRow>(text, params);
  return paged(r.rows, q.limit, (x) => ({
    id: x.id,
    entryKind: x.entry_kind,
    points: Number(x.points),
    sourceType: x.source_type,
    sourceId: x.source_id,
    occurredAt: x.occurred_at.toISOString(),
    expiresAt: x.expires_at === null ? null : x.expires_at.toISOString(),
  }));
}

/** Index: redemptions_flagged_idx (tenant_id, created_at desc, id desc) where flags are set and unresolved. */
export function flaggedQuery(tenantId: string, q: { limit: number; after?: string | undefined }) {
  const params: unknown[] = [tenantId];
  let keyset = "";
  if (q.after !== undefined) {
    const c = decodeCursor(q.after);
    params.push(c.key, c.id);
    keyset = "and (created_at, id) < ($2::timestamptz, $3::uuid)";
  }
  params.push(q.limit + 1);
  const text = `select id, sale_id, customer_id, points::text as points, value_minor::text as value_minor, mode, flags,
      resolved_at, created_at::text as sort_key
    from loyalty.redemptions
    where tenant_id = $1 and cardinality(flags) > 0 and resolved_at is null ${keyset}
    order by created_at desc, id desc limit $${String(params.length)}`;
  return { text, params };
}

export async function listFlagged(
  tx: TxHandle,
  tenantId: string,
  q: { limit: number; after?: string | undefined },
) {
  const { text, params } = flaggedQuery(tenantId, q);
  const r = await tx.query<{
    id: string;
    sale_id: string;
    customer_id: string | null;
    points: string;
    value_minor: string;
    mode: string;
    flags: string[];
    resolved_at: Date | null;
    sort_key: string;
  }>(text, params);
  return paged(r.rows, q.limit, (x) => ({
    id: x.id,
    saleId: x.sale_id,
    customerId: x.customer_id,
    points: Number(x.points),
    valueMinor: Number(x.value_minor),
    mode: x.mode,
    flags: x.flags,
    resolvedAt: x.resolved_at === null ? null : x.resolved_at.toISOString(),
  }));
}

/** Defaults shown before the first PUT (nothing is stored for an unconfigured program). */
export const DEFAULT_SETTINGS = {
  enabled: false,
  currency: "USD",
  earnMinorPerPoint: 100,
  pointValueMinor: 1,
  expiryMonths: null,
  offlineCapBps: 5000,
  offlineCapMaxMinor: null,
  pendingTtlMinutes: 1440,
  version: 0,
  ...OPERATOR_DEFAULTS,
};

export async function getSettings(tx: TxHandle, tenantId: string) {
  const r = await tx.query<{
    enabled: boolean;
    currency: string;
    earn: number;
    value: number;
    months: number | null;
    bps: number;
    max: string | null;
    ttl: number;
    version: number;
    op: boolean;
    opm: number;
    ut: number;
    ub: number;
    lb: number;
    lm: number;
  }>(
    `select enabled, currency, earn_minor_per_point as earn, point_value_minor as value, expiry_months as months,
       offline_cap_bps as bps, offline_cap_max_minor::text as max, pending_ttl_minutes as ttl, version,
       operator_points_enabled as op, operator_minor_per_point as opm, upsell_line_threshold as ut,
       upsell_bonus_points as ub, low_void_bonus_points as lb, low_void_max_bps as lm
     from loyalty.settings where tenant_id = $1`,
    [tenantId],
  );
  const s = r.rows[0];
  return s === undefined
    ? DEFAULT_SETTINGS
    : {
        enabled: s.enabled,
        currency: s.currency,
        earnMinorPerPoint: s.earn,
        pointValueMinor: s.value,
        expiryMonths: s.months,
        offlineCapBps: s.bps,
        offlineCapMaxMinor: s.max === null ? null : Number(s.max),
        pendingTtlMinutes: s.ttl,
        version: s.version,
        operatorPointsEnabled: s.op,
        operatorMinorPerPoint: s.opm,
        upsellLineThreshold: s.ut,
        upsellBonusPoints: s.ub,
        lowVoidBonusPoints: s.lb,
        lowVoidMaxBps: s.lm,
      };
}

export async function listTiers(tx: TxHandle, tenantId: string) {
  const r = await tx.query<{ id: string; name: string; rank: number; min: string; bps: number }>(
    `select id, name, rank, min_lifetime_points::text as min, multiplier_bps as bps
       from loyalty.tiers where tenant_id = $1 order by rank`,
    [tenantId],
  );
  return {
    items: r.rows.map((t) => ({
      id: t.id,
      name: t.name,
      rank: t.rank,
      minLifetimePoints: Number(t.min),
      multiplierBps: t.bps,
    })),
  };
}

/** Configuration list, not history: a catalog of rewards stays small, so it is capped at 200 and not paged. */
export async function listRewards(tx: TxHandle, tenantId: string) {
  const r = await tx.query<{
    id: string;
    name: string;
    cost: string;
    value: string;
    currency: string;
    active: boolean;
    version: number;
  }>(
    `select id, name, cost_points::text as cost, value_minor::text as value, currency, active, version
       from loyalty.rewards where tenant_id = $1 order by cost_points, id limit 200`,
    [tenantId],
  );
  return { items: r.rows.map(rewardView) };
}

export const rewardView = (r: {
  id: string;
  name: string;
  cost: string;
  value: string;
  currency: string;
  active: boolean;
  version: number;
}) => ({
  id: r.id,
  name: r.name,
  costPoints: Number(r.cost),
  valueMinor: Number(r.value),
  currency: r.currency,
  active: r.active,
  version: r.version,
});

export interface EarnRuleRow {
  id: string;
  kind: "category" | "promotion";
  target_id: string;
  multiplier_bps: number;
  starts_at: Date | null;
  ends_at: Date | null;
  active: boolean;
  version: number;
}
export const EARN_RULE_COLS =
  "id, kind, target_id, multiplier_bps, starts_at, ends_at, active, version";

export const earnRuleView = (r: EarnRuleRow) => ({
  id: r.id,
  kind: r.kind,
  targetId: r.target_id,
  multiplierBps: r.multiplier_bps,
  startsAt: r.starts_at === null ? null : r.starts_at.toISOString(),
  endsAt: r.ends_at === null ? null : r.ends_at.toISOString(),
  active: r.active,
  version: r.version,
});

/** Configuration list, capped at 200 like rewards: active first, then newest. Index: earn_rules_pkey (tenant first). */
export async function listEarnRules(tx: TxHandle, tenantId: string) {
  const r = await tx.query<EarnRuleRow>(
    `select ${EARN_RULE_COLS} from loyalty.earn_rules where tenant_id = $1
      order by active desc, created_at desc, id desc limit 200`,
    [tenantId],
  );
  return { items: r.rows.map(earnRuleView) };
}

/** Points of one operator-activity row set, grouped per operator: one aggregate query on operator_activity_board_idx. */
export const leaderboardSql = `select operator_id,
    coalesce(sum(points) filter (where kind = 'sale'), 0)::bigint as pts,
    count(*) filter (where kind = 'sale')::int as sales,
    count(*) filter (where kind = 'void')::int as voids
  from loyalty.operator_activity
  where tenant_id = $1 and branch_id = $2 and month = $3::date
  group by operator_id`;

/**
 * Branch leaderboard for a UTC month ("YYYY-MM"): points only, rank 1 = most points (ties share a rank, then operator
 * id order). The low-void bonus is applied here, at read time, to any month (also the running one). A tenant with
 * operator points off gets an empty board.
 */
export async function leaderboard(tx: TxHandle, tenantId: string, branchId: string, month: string) {
  const s = await tx.query<{ on: boolean; lb: number; lm: number }>(
    `select operator_points_enabled as on, low_void_bonus_points as lb, low_void_max_bps as lm
       from loyalty.settings where tenant_id = $1`,
    [tenantId],
  );
  const cfg = s.rows[0];
  if (cfg?.on !== true) return { items: [] };
  const r = await tx.query<{ operator_id: string; pts: string; sales: number; voids: number }>(
    leaderboardSql,
    [tenantId, branchId, `${month}-01`],
  );
  const rows = r.rows
    .map((x) => ({
      operatorId: x.operator_id,
      points: operatorScore(Number(x.pts), x.sales, x.voids, {
        lowVoidBonusPoints: cfg.lb,
        lowVoidMaxBps: cfg.lm,
      }),
    }))
    .sort((a, b) => b.points - a.points || (a.operatorId < b.operatorId ? -1 : 1));
  return { items: rankRows(rows) };
}
