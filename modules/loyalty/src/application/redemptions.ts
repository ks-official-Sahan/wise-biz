import { PointsExpiredV1, PointsRedeemedV1, RedemptionResolvedV1 } from "@wise-biz/contracts";
import { DomainError } from "@wise-biz/errors";

import { loadAccount, loadSettings, loyaltyEvent, pendingExpiry, resolveLocked } from "../ctx.ts";
import { post } from "../ledger.ts";

import type { RedeemRequest, ResolveRedemptionRequest } from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

type Input = z.infer<typeof RedeemRequest>;

const notFound = () => new DomainError("NOT_FOUND", "Not found");
const conflict = (message: string) => new DomainError("CONFLICT", message);

interface Row {
  id: string;
  customer_id: string;
  sale_id: string;
  points: string;
  value_minor: string;
  reward_id: string | null;
  balance_after: string | null;
  released: boolean;
}

/**
 * Online redemption: a hard gate under the customer's lock. The client id is the redemption id and the idempotency
 * identity (same id + same request returns the first result, same id + a different request is a 409). The debit is
 * refused (409 INSUFFICIENT_POINTS, nothing written) when the account is closed or the spendable balance, which is the
 * balance minus points that expired but are not swept yet, is below the request: so debt blocks it, and online the
 * balance never goes below 0. The redemption is linked to its sale by saleId; the sale's loyalty tender settles it.
 */
export async function redeemCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: Input,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const settings = await loadSettings(tx, tenantId);
  if (settings?.enabled !== true) throw notFound();

  // A terminal still holding a merged-away id redeems against the target.
  const customerId = await resolveLocked(tx, tenantId, b.customerId);
  const account = await loadAccount(tx, tenantId, customerId, true);

  const prior = await tx.query<Row>(
    `select r.id, r.customer_id, r.sale_id, r.points::text, r.value_minor::text, r.reward_id, r.balance_after::text,
       exists (select 1 from loyalty.redemption_settlements s where s.tenant_id = r.tenant_id and s.redemption_id = r.id
               and s.outcome in ('abandoned', 'voided')) as released
     from loyalty.redemptions r where r.tenant_id = $1 and (r.id = $2 or r.sale_id = $3)`,
    [tenantId, b.id, b.saleId],
  );
  const old = prior.rows[0];
  if (old !== undefined) {
    const same =
      old.id === b.id &&
      (old.customer_id === b.customerId || old.customer_id === customerId) &&
      old.sale_id === b.saleId &&
      (b.rewardId === undefined
        ? old.reward_id === null && Number(old.points) === b.points
        : old.reward_id === b.rewardId);
    if (!same) throw conflict("redemption id or sale already used with a different request");
    if (old.released) throw conflict("redemption was released");
    // Replay: the first result, no new rows, no events.
    return {
      status: 200,
      body: {
        redemptionId: old.id,
        points: Number(old.points),
        valueMinor: Number(old.value_minor),
        balanceAfter: Number(old.balance_after ?? account?.balance ?? 0),
      },
      audit: [
        { action: "loyalty.redemption.replayed", entity: "loyalty.redemption", entityId: old.id },
      ],
      noEvents: true,
    };
  }

  let points: number;
  let valueMinor: number;
  if (b.rewardId === undefined) {
    points = b.points ?? 0;
    valueMinor = points * settings.pointValueMinor;
  } else {
    const rw = await tx.query<{ cost: string; value: string; currency: string }>(
      `select cost_points::text as cost, value_minor::text as value, currency from loyalty.rewards
       where tenant_id = $1 and id = $2 and active`,
      [tenantId, b.rewardId],
    );
    const r = rw.rows[0];
    if (r?.currency !== settings.currency) throw notFound();
    points = Number(r.cost);
    valueMinor = Number(r.value);
  }
  if (!Number.isSafeInteger(valueMinor))
    throw new DomainError("VALIDATION_FAILED", "invalid request");

  let spendable = 0;
  let expire = null;
  if (account !== null && account.status === "active") {
    expire = await pendingExpiry(tx, tenantId, customerId, ctx.now);
    spendable = account.balance + (expire?.points ?? 0);
  }
  if (spendable < points) {
    throw new DomainError("INSUFFICIENT_POINTS", "Not enough points to redeem");
  }

  const posted = await post(tx, tenantId, [
    ...(expire === null ? [] : [expire]),
    {
      id: ctx.ids.uuidv7(),
      customerId: customerId,
      kind: "redeem",
      points: -points,
      sourceType: "redemption",
      sourceId: b.id,
      occurredAt: ctx.now,
      actorId: ctx.userId,
    },
  ]);
  const a = posted.accounts[0];
  if (a === undefined) throw new DomainError("INTERNAL", "redemption was not posted");
  try {
    await tx.query(
      `insert into loyalty.redemptions
         (tenant_id, id, sale_id, customer_id, points, value_minor, currency, reward_id, balance_after, mode, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'online', $10)`,
      [
        tenantId,
        b.id,
        b.saleId,
        customerId,
        points,
        valueMinor,
        settings.currency,
        b.rewardId ?? null,
        a.balance,
        ctx.now,
      ],
    );
  } catch (e) {
    // A concurrent request for the same sale from another customer's lock: the unique key decides.
    if ((e as { code?: string }).code === "23505") throw conflict("sale already has a redemption");
    throw e;
  }
  return {
    status: 201,
    body: { redemptionId: b.id, points, valueMinor, balanceAfter: a.balance },
    audit: [
      {
        action: "loyalty.redemption.created",
        entity: "loyalty.redemption",
        entityId: b.id,
        after: { points, valueMinor },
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
                balanceAfter: a.balance + points,
                accountVersion: a.version,
              },
              ctx.now,
            ),
          ]),
      loyaltyEvent(
        PointsRedeemedV1,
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
          redemptionId: b.id,
          saleId: b.saleId,
          points,
          valueMinor,
          mode: "online",
          flags: [],
          balanceAfter: a.balance,
          accountVersion: a.version,
        },
        ctx.now,
      ),
    ],
  };
}

/**
 * Closes a flagged redemption in the review queue, once. It moves no points: a manager corrects a balance with an
 * adjustment. 404: no such redemption in this tenant. 409: already resolved, or never flagged. The note is audit only.
 */
export async function resolveRedemptionCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: z.infer<typeof ResolveRedemptionRequest>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const r = await tx.query<{
    sale_id: string;
    customer_id: string | null;
    flags: string[];
    resolved_at: Date | null;
    points: string;
    value_minor: string;
    mode: string;
  }>(
    `select sale_id, customer_id, flags, resolved_at, points::text, value_minor::text, mode from loyalty.redemptions
     where tenant_id = $1 and id = $2 for update`,
    [tenantId, id],
  );
  const row = r.rows[0];
  if (row === undefined) throw notFound();
  if (row.resolved_at !== null) throw conflict("redemption is already resolved");
  if (row.flags.length === 0) throw conflict("redemption is not flagged");
  await tx.query(
    "update loyalty.redemptions set resolved_at = $3, resolved_by = $4 where tenant_id = $1 and id = $2",
    [tenantId, id, ctx.now, ctx.userId],
  );
  const resolvedAt = ctx.now.toISOString();
  return {
    status: 200,
    body: {
      id,
      saleId: row.sale_id,
      customerId: row.customer_id,
      points: Number(row.points),
      valueMinor: Number(row.value_minor),
      mode: row.mode,
      flags: row.flags,
      resolvedAt,
    },
    audit: [
      {
        action: "loyalty.redemption.resolved",
        entity: "loyalty.redemption",
        entityId: id,
        after: { flags: row.flags },
        ...(b.note === undefined ? {} : { reason: b.note }),
      },
    ],
    events: [
      loyaltyEvent(
        RedemptionResolvedV1,
        {
          tenantId,
          correlationId: ctx.requestId,
          source: "api/loyalty",
          actor: { type: "user", id: ctx.userId },
          eventId: ctx.ids.uuidv7(),
        },
        row.customer_id ?? row.sale_id,
        {
          redemptionId: id,
          saleId: row.sale_id,
          customerId: row.customer_id,
          resolvedBy: ctx.userId,
          resolvedAt,
        },
        ctx.now,
      ),
    ],
  };
}
