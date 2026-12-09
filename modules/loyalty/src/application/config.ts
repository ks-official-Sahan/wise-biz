import { PointsAdjustedV1, PointsExpiredV1, SettingsUpdatedV1 } from "@wise-biz/contracts";
import { DomainError } from "@wise-biz/errors";

import {
  expiryFor,
  loadAccount,
  loadSettings,
  loyaltyEvent,
  pendingExpiry,
  resolveLocked,
} from "../ctx.ts";
import { EarnRuleChangedV1 } from "../events.ts";
import { post } from "../ledger.ts";

import { EARN_RULE_COLS, earnRuleView, getSettings, rewardView } from "./queries.ts";

import type * as S from "../schemas.ts";
import type { EarnRuleRow } from "./queries.ts";
import type { AdjustRequest } from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

const conflict = (message: string) => new DomainError("CONFLICT", message);
const notFound = () => new DomainError("NOT_FOUND", "Not found");
const isUnique = (e: unknown) => (e as { code?: string } | null)?.code === "23505";

/** If-Match carries the row version (an ETag may quote it or mark it weak). Missing or malformed is a 422. */
export function parseIfMatch(header: string | undefined): number {
  const m = /^(?:W\/)?"?(\d{1,9})"?$/.exec(header?.trim() ?? "");
  if (m?.[1] === undefined) {
    throw new DomainError(
      "VALIDATION_FAILED",
      "If-Match header with the current version is required",
    );
  }
  return Number(m[1]);
}
const stale = () =>
  new DomainError("PRECONDITION_FAILED", "Version is out of date; reload and retry");

/**
 * Manual correction: a signed ledger row (source adjustment, id) under the customer lock. The id is the idempotency
 * identity: the same request again returns the first result. A debit may not push the balance below zero.
 */
export async function adjustCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: z.infer<typeof AdjustRequest>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const customerId = await resolveLocked(tx, tenantId, b.customerId);
  const account = await loadAccount(tx, tenantId, customerId, true);
  const prior = await tx.query<{ customer_id: string; points: string }>(
    `select customer_id, points::text from loyalty.points_ledger
      where tenant_id = $1 and source_type = 'adjustment' and source_id = $2 and entry_kind = 'adjust' and source_line = 0`,
    [tenantId, b.id],
  );
  const old = prior.rows[0];
  if (old !== undefined) {
    if (
      (old.customer_id !== b.customerId && old.customer_id !== customerId) ||
      Number(old.points) !== b.points
    ) {
      throw conflict("adjustment id already used with a different request");
    }
    return {
      status: 200,
      body: { adjustmentId: b.id, points: b.points, balanceAfter: account?.balance ?? 0 },
      audit: [
        { action: "loyalty.adjustment.replayed", entity: "loyalty.adjustment", entityId: b.id },
      ],
      noEvents: true,
    };
  }
  if (account?.status === "closed") throw conflict("account is closed");
  // A debit must not spend lapsed points: take the pending expiry first, in the same post (see pendingExpiry).
  const expire = b.points < 0 ? await pendingExpiry(tx, tenantId, customerId, ctx.now) : null;
  if (b.points < 0 && (account?.balance ?? 0) + (expire?.points ?? 0) + b.points < 0) {
    throw new DomainError("INSUFFICIENT_POINTS", "Adjustment would take the balance below zero");
  }
  const settings = await loadSettings(tx, tenantId);
  const posted = await post(tx, tenantId, [
    ...(expire === null ? [] : [expire]),
    {
      id: ctx.ids.uuidv7(),
      customerId: customerId,
      kind: "adjust",
      points: b.points,
      sourceType: "adjustment",
      sourceId: b.id,
      occurredAt: ctx.now,
      expiresAt: b.points > 0 ? expiryFor(settings, ctx.now) : null,
      actorId: ctx.userId,
    },
  ]);
  const a = posted.accounts[0];
  if (a === undefined) throw new DomainError("INTERNAL", "adjustment was not posted");
  return {
    status: 201,
    body: { adjustmentId: b.id, points: b.points, balanceAfter: a.balance },
    audit: [
      {
        action: "loyalty.points.adjusted",
        entity: "loyalty.adjustment",
        entityId: b.id,
        after: { customerId: customerId, points: b.points },
        reason: b.reason,
      },
    ],
    events: [
      ...(expire === null || !posted.inserted.includes(expire.id)
        ? []
        : [
            loyaltyEvent(
              PointsExpiredV1,
              {
                tenantId,
                correlationId: ctx.requestId,
                source: "api/loyalty",
                actor: { type: "user", id: ctx.userId },
                eventId: ctx.ids.uuidv7(),
              },
              customerId,
              {
                customerId: customerId,
                points: expire.points,
                balanceAfter: a.balance - b.points,
                accountVersion: a.version,
              },
              ctx.now,
            ),
          ]),
      loyaltyEvent(
        PointsAdjustedV1,
        {
          tenantId,
          correlationId: ctx.requestId,
          source: "api/loyalty",
          actor: { type: "user", id: ctx.userId },
          eventId: ctx.ids.uuidv7(),
        },
        customerId,
        {
          customerId: customerId,
          adjustmentId: b.id,
          points: b.points,
          balanceAfter: a.balance,
          accountVersion: a.version,
        },
        ctx.now,
      ),
    ],
  };
}

/**
 * Create or replace the program settings. If-Match is the stored version; 0 means "never configured": the first PUT
 * inserts the row and seeds the default tier "Member" (0 points, 10000 bps). A stale version is a 412.
 */
export async function putSettingsCommand(
  tx: TxHandle,
  ctx: CommandContext,
  ifMatch: string | undefined,
  b: z.infer<typeof S.SettingsInput>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const version = parseIfMatch(ifMatch);
  const before = await getSettings(tx, tenantId);
  const values = [
    b.enabled,
    b.currency,
    b.earnMinorPerPoint,
    b.pointValueMinor,
    b.expiryMonths,
    b.offlineCapBps,
    b.offlineCapMaxMinor,
    b.pendingTtlMinutes,
    b.operatorPointsEnabled,
    b.operatorMinorPerPoint,
    b.upsellLineThreshold,
    b.upsellBonusPoints,
    b.lowVoidBonusPoints,
    b.lowVoidMaxBps,
  ];
  let next: number;
  if (version === 0) {
    const r = await tx.query(
      `insert into loyalty.settings (tenant_id, enabled, currency, earn_minor_per_point, point_value_minor, expiry_months,
         offline_cap_bps, offline_cap_max_minor, pending_ttl_minutes, operator_points_enabled, operator_minor_per_point,
         upsell_line_threshold, upsell_bonus_points, low_void_bonus_points, low_void_max_bps)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) on conflict (tenant_id) do nothing`,
      [tenantId, ...values],
    );
    if (r.rowCount !== 1) throw stale();
    await tx.query(
      `insert into loyalty.tiers (tenant_id, id, name, rank, min_lifetime_points, multiplier_bps)
       select $1, $2, 'Member', 0, 0, 10000 where not exists (select 1 from loyalty.tiers where tenant_id = $1)`,
      [tenantId, ctx.ids.uuidv7()],
    );
    next = 1;
  } else {
    const r = await tx.query(
      `update loyalty.settings set enabled = $2, currency = $3, earn_minor_per_point = $4, point_value_minor = $5,
         expiry_months = $6, offline_cap_bps = $7, offline_cap_max_minor = $8, pending_ttl_minutes = $9,
         operator_points_enabled = $10, operator_minor_per_point = $11, upsell_line_threshold = $12,
         upsell_bonus_points = $13, low_void_bonus_points = $14, low_void_max_bps = $15,
         version = version + 1, updated_at = now()
       where tenant_id = $1 and version = $16`,
      [tenantId, ...values, version],
    );
    if (r.rowCount !== 1) throw stale();
    next = version + 1;
  }
  return {
    status: 200,
    body: { ...b, version: next },
    audit: [
      {
        action: "loyalty.settings.updated",
        entity: "loyalty.settings",
        entityId: tenantId,
        before,
        after: { ...b, version: next },
      },
    ],
    events: [
      loyaltyEvent(
        SettingsUpdatedV1,
        {
          tenantId,
          correlationId: ctx.requestId,
          source: "api/loyalty",
          actor: { type: "user", id: ctx.userId },
          eventId: ctx.ids.uuidv7(),
        },
        "settings",
        {
          enabled: b.enabled,
          currency: b.currency,
          pointValueMinor: b.pointValueMinor,
          offlineCapBps: b.offlineCapBps,
          offlineCapMaxMinor: b.offlineCapMaxMinor,
          pendingTtlMinutes: b.pendingTtlMinutes,
          version: next,
        },
        ctx.now,
      ),
    ],
  };
}

export async function createTierCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: z.infer<typeof S.CreateTier>,
): Promise<CommandResult> {
  const id = b.id ?? ctx.ids.uuidv7();
  try {
    await tx.query(
      `insert into loyalty.tiers (tenant_id, id, name, rank, min_lifetime_points, multiplier_bps)
       values ($1, $2, $3, $4, $5, $6)`,
      [ctx.tenant.tenantId, id, b.name, b.rank, b.minLifetimePoints, b.multiplierBps],
    );
  } catch (e) {
    if (isUnique(e)) throw conflict("a tier with this id or rank already exists");
    throw e;
  }
  const body = {
    id,
    name: b.name,
    rank: b.rank,
    minLifetimePoints: b.minLifetimePoints,
    multiplierBps: b.multiplierBps,
  };
  return {
    status: 201,
    body,
    audit: [{ action: "loyalty.tier.created", entity: "loyalty.tier", entityId: id, after: body }],
    noEvents: true,
  };
}

const TIER_COLS = {
  name: "name",
  rank: "rank",
  minLifetimePoints: "min_lifetime_points",
  multiplierBps: "multiplier_bps",
} as const;

export async function patchTierCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: z.infer<typeof S.PatchTier>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const sets: string[] = [];
  const params: unknown[] = [tenantId, id];
  for (const [k, col] of Object.entries(TIER_COLS)) {
    const v = b[k as keyof typeof TIER_COLS];
    if (v !== undefined) {
      params.push(v);
      sets.push(`${col} = $${String(params.length)}`);
    }
  }
  let row;
  try {
    row = await tx.query<{ id: string; name: string; rank: number; min: string; bps: number }>(
      `update loyalty.tiers set ${sets.join(", ")}, updated_at = now() where tenant_id = $1 and id = $2
       returning id, name, rank, min_lifetime_points::text as min, multiplier_bps as bps`,
      params,
    );
  } catch (e) {
    if (isUnique(e)) throw conflict("a tier with this rank already exists");
    throw e;
  }
  const t = row.rows[0];
  if (t === undefined) throw notFound();
  const body = {
    id: t.id,
    name: t.name,
    rank: t.rank,
    minLifetimePoints: Number(t.min),
    multiplierBps: t.bps,
  };
  return {
    status: 200,
    body,
    audit: [{ action: "loyalty.tier.updated", entity: "loyalty.tier", entityId: id, after: body }],
    noEvents: true,
  };
}

export async function createRewardCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: z.infer<typeof S.CreateReward>,
): Promise<CommandResult> {
  const id = b.id ?? ctx.ids.uuidv7();
  try {
    await tx.query(
      `insert into loyalty.rewards (tenant_id, id, name, cost_points, value_minor, currency, active)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [ctx.tenant.tenantId, id, b.name, b.costPoints, b.valueMinor, b.currency, b.active],
    );
  } catch (e) {
    if (isUnique(e)) throw conflict("a reward with this id already exists");
    throw e;
  }
  const body = {
    id,
    name: b.name,
    costPoints: b.costPoints,
    valueMinor: b.valueMinor,
    currency: b.currency,
    active: b.active,
    version: 1,
  };
  return {
    status: 201,
    body,
    audit: [
      { action: "loyalty.reward.created", entity: "loyalty.reward", entityId: id, after: body },
    ],
    noEvents: true,
  };
}

const REWARD_COLS = {
  name: "name",
  costPoints: "cost_points",
  valueMinor: "value_minor",
  currency: "currency",
  active: "active",
} as const;

export async function patchRewardCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  ifMatch: string | undefined,
  b: z.infer<typeof S.PatchReward>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const version = parseIfMatch(ifMatch);
  const params: unknown[] = [tenantId, id, version];
  const sets: string[] = [];
  for (const [k, col] of Object.entries(REWARD_COLS)) {
    const v = b[k as keyof typeof REWARD_COLS];
    if (v !== undefined) {
      params.push(v);
      sets.push(`${col} = $${String(params.length)}`);
    }
  }
  const r = await tx.query<{
    id: string;
    name: string;
    cost: string;
    value: string;
    currency: string;
    active: boolean;
    version: number;
  }>(
    `update loyalty.rewards set ${sets.join(", ")}, version = version + 1, updated_at = now()
      where tenant_id = $1 and id = $2 and version = $3
      returning id, name, cost_points::text as cost, value_minor::text as value, currency, active, version`,
    params,
  );
  const row = r.rows[0];
  if (row === undefined) {
    // Distinguish "no such reward" (404) from "stale version" (412) with one indexed read.
    const exists = await tx.query(
      "select 1 from loyalty.rewards where tenant_id = $1 and id = $2",
      [tenantId, id],
    );
    throw exists.rowCount === 1 ? stale() : notFound();
  }
  const body = rewardView(row);
  return {
    status: 200,
    body,
    audit: [
      { action: "loyalty.reward.updated", entity: "loyalty.reward", entityId: id, after: body },
    ],
    noEvents: true,
  };
}

const isCheck = (e: unknown) => (e as { code?: string } | null)?.code === "23514";

/** Audit row and the one outbox event for a rule change; ids and flags only. */
function earnRuleResult(ctx: CommandContext, row: EarnRuleRow, action: string, status: 200 | 201) {
  const body = earnRuleView(row);
  return {
    status,
    body,
    audit: [{ action, entity: "loyalty.earn_rule", entityId: row.id, after: body }],
    events: [
      loyaltyEvent(
        EarnRuleChangedV1,
        {
          tenantId: ctx.tenant.tenantId,
          correlationId: ctx.requestId,
          source: "api/loyalty",
          actor: { type: "user", id: ctx.userId },
          eventId: ctx.ids.uuidv7(),
        },
        row.id,
        {
          ruleId: row.id,
          kind: row.kind,
          targetId: row.target_id,
          active: row.active,
          version: row.version,
        },
        ctx.now,
      ),
    ],
  } satisfies CommandResult;
}

export async function createEarnRuleCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: z.infer<typeof S.CreateEarnRule>,
): Promise<CommandResult> {
  const id = b.id ?? ctx.ids.uuidv7();
  let row: EarnRuleRow | undefined;
  try {
    const r = await tx.query<EarnRuleRow>(
      `insert into loyalty.earn_rules (tenant_id, id, kind, target_id, multiplier_bps, starts_at, ends_at, active)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning ${EARN_RULE_COLS}`,
      [
        ctx.tenant.tenantId,
        id,
        b.kind,
        b.targetId,
        b.multiplierBps,
        b.startsAt,
        b.endsAt,
        b.active,
      ],
    );
    row = r.rows[0];
  } catch (e) {
    if (isUnique(e))
      throw conflict("an earn rule with this id, or an active one for this target, exists");
    throw e;
  }
  if (row === undefined) throw new DomainError("INTERNAL", "earn rule was not created");
  return earnRuleResult(ctx, row, "loyalty.earn_rule.created", 201);
}

const EARN_RULE_COLS_MAP = {
  multiplierBps: "multiplier_bps",
  startsAt: "starts_at",
  endsAt: "ends_at",
  active: "active",
} as const;

/** If-Match: current version. Deactivate with active = false. Reactivating onto a target with another active rule is a 409. */
export async function patchEarnRuleCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  ifMatch: string | undefined,
  b: z.infer<typeof S.PatchEarnRule>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const version = parseIfMatch(ifMatch);
  const params: unknown[] = [tenantId, id, version];
  const sets: string[] = [];
  for (const [k, col] of Object.entries(EARN_RULE_COLS_MAP)) {
    const v = b[k as keyof typeof EARN_RULE_COLS_MAP];
    if (v !== undefined) {
      params.push(v);
      sets.push(`${col} = $${String(params.length)}`);
    }
  }
  let row: EarnRuleRow | undefined;
  try {
    const r = await tx.query<EarnRuleRow>(
      `update loyalty.earn_rules set ${sets.join(", ")}, version = version + 1, updated_at = now()
        where tenant_id = $1 and id = $2 and version = $3 returning ${EARN_RULE_COLS}`,
      params,
    );
    row = r.rows[0];
  } catch (e) {
    if (isUnique(e)) throw conflict("another active earn rule exists for this target");
    // The merged window (stored value + patch) is inverted: only the database sees both halves.
    if (isCheck(e)) throw new DomainError("VALIDATION_FAILED", "endsAt must be after startsAt");
    throw e;
  }
  if (row === undefined) {
    const exists = await tx.query(
      "select 1 from loyalty.earn_rules where tenant_id = $1 and id = $2",
      [tenantId, id],
    );
    throw exists.rowCount === 1 ? stale() : notFound();
  }
  return earnRuleResult(ctx, row, "loyalty.earn_rule.updated", 200);
}
