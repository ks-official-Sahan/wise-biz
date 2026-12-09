import { createHash } from "node:crypto";

import {
  PointsExpiredV1,
  PointsRedeemedV1,
  PointsReversedV1,
  RedemptionFlaggedV1,
} from "@wise-biz/contracts";
import { uuidv7 } from "@wise-biz/ids";

import {
  emit,
  expiryFor,
  loadAccount,
  lockCustomers,
  resolveLocked,
  pendingExpiry,
  postEntries,
  view,
} from "./ctx.ts";
import { offlineCap, postHocPoints } from "./domain/index.ts";

import type { Ctx, Settings } from "./ctx.ts";

type Flag =
  | "over_cap"
  | "insufficient_balance"
  | "account_closed"
  | "tender_mismatch"
  | "currency_mismatch"
  | "no_customer";
export type Outcome = "tendered" | "voided" | "abandoned";

export interface RedemptionRef {
  id: string;
  /** Whose ledger holds the debit (the customer when the redemption was made). */
  customerId: string;
  saleId: string;
  /** Who owns those points now: customerId, or the target after a merge. Credits go here. Default customerId. */
  ownerId?: string;
}
export interface Found extends RedemptionRef {
  ownerId: string;
  points: number;
  valueMinor: number;
  abandoned: boolean;
}

export async function findBySale(c: Ctx, saleId: string): Promise<Found | null> {
  const r = await c.q.query<{
    id: string;
    customer_id: string;
    owner_id: string;
    points: string;
    value_minor: string;
    abandoned: boolean;
  }>(
    `select r.id, r.customer_id, coalesce(al.target_id, r.customer_id) as owner_id, r.points::text, r.value_minor::text,
       exists (select 1 from loyalty.redemption_settlements s
               where s.tenant_id = r.tenant_id and s.redemption_id = r.id and s.outcome = 'abandoned') as abandoned
     from loyalty.redemptions r
       left join loyalty.customer_aliases al on al.tenant_id = r.tenant_id and al.source_id = r.customer_id
     where r.tenant_id = $1 and r.sale_id = $2 and r.customer_id is not null`,
    [c.tenantId, saleId],
  );
  const x = r.rows[0];
  return x === undefined
    ? null
    : {
        id: x.id,
        customerId: x.customer_id,
        ownerId: x.owner_id,
        saleId,
        points: Number(x.points),
        valueMinor: Number(x.value_minor),
        abandoned: x.abandoned,
      };
}

/** Writes the settlement row (the gate: false when this outcome was already recorded) and stamps settled_at. */
async function markSettled(
  c: Ctx,
  redemptionId: string,
  outcome: Outcome,
  at: Date,
): Promise<boolean> {
  const r = await c.q.query(
    `insert into loyalty.redemption_settlements (tenant_id, redemption_id, outcome)
     values ($1, $2, $3) on conflict do nothing`,
    [c.tenantId, redemptionId, outcome],
  );
  if (r.rowCount !== 1) return false;
  await c.q.query(
    `update loyalty.redemptions set settled_at = coalesce(settled_at, $3)
     where tenant_id = $1 and id = $2`,
    [c.tenantId, redemptionId, at.toISOString()],
  );
  return true;
}

const addFlags = (c: Ctx, redemptionId: string, flags: readonly Flag[]) =>
  c.q.query(
    `update loyalty.redemptions set flags = (select array(select distinct f from unnest(flags || $3::text[]) f order by f))
     where tenant_id = $1 and id = $2`,
    [c.tenantId, redemptionId, flags],
  );

function emitFlagged(
  c: Ctx,
  r: { id: string; customerId: string | null; saleId: string; points: number },
  flags: readonly Flag[],
  balanceAfter: number,
  accountVersion: number,
  at: Date,
): void {
  emit(
    c,
    RedemptionFlaggedV1,
    r.customerId ?? r.saleId,
    {
      customerId: r.customerId,
      redemptionId: r.id,
      saleId: r.saleId,
      points: r.points,
      flags,
      balanceAfter,
      accountVersion,
    },
    at,
  );
}

/**
 * A completed sale carried a loyalty tender worth `valueMinor`. Match it to the online redemption for this sale and
 * settle it (flag tender_mismatch when the amounts differ). With no live redemption (an offline sale, or a hold the
 * abandon sweep already released) debit ceil(value / point value) now, in full: the goods are gone, so the balance may
 * go negative and the redemption is flagged for review (insufficient_balance, over_cap, account_closed). Never throws on
 * a business condition. Returns the points this sale redeemed.
 */
export async function settleLoyaltyTender(
  c: Ctx,
  sale: { saleId: string; customerId: string | null; currency: string; occurredAt: Date },
  valueMinor: number,
  settings: Settings,
): Promise<number> {
  const points = postHocPoints(valueMinor, settings.pointValueMinor);
  const customerId = (await findBySale(c, sale.saleId))?.ownerId ?? sale.customerId;
  // Anonymous sale, no online redemption: nobody to debit. Record it for the review queue.
  if (customerId === null) {
    const flags: Flag[] = [
      "no_customer",
      ...(sale.currency === settings.currency ? [] : (["currency_mismatch"] as const)),
    ];
    const id = uuidv7();
    await c.q.query(
      `insert into loyalty.redemptions
         (tenant_id, id, sale_id, customer_id, points, value_minor, currency, mode, flags)
       values ($1, $2, $3, null, $4, $5, $6, 'settled_post_hoc', $7::text[])
       on conflict (tenant_id, sale_id) do nothing`,
      [c.tenantId, id, sale.saleId, points, valueMinor, sale.currency, flags],
    );
    await markSettled(c, id, "tendered", sale.occurredAt);
    emitFlagged(
      c,
      { id, customerId: null, saleId: sale.saleId, points },
      flags,
      0,
      0,
      sale.occurredAt,
    );
    return points;
  }
  // Both customers in sorted order, so two sales with crossed roles cannot deadlock on the advisory locks.
  await lockCustomers(c.q, c.tenantId, [customerId, sale.customerId]);
  const rd = await findBySale(c, sale.saleId);
  const at = sale.occurredAt;
  const customerMismatch = rd !== null && rd.ownerId !== sale.customerId;

  // Points do not convert across currencies: never debit; a held online redemption is released, and the sale is flagged for review (still recorded by the caller).
  if (sale.currency !== settings.currency) {
    // The sale did not use the held points: give them back the way the abandon sweep does (gated by the settlement key).
    if (rd !== null && !rd.abandoned) await restoreRedemption(c, rd, "abandoned", at, settings);
    const a = await loadAccount(c.q, c.tenantId, customerId);
    const balance = a?.balance ?? 0;
    const redemptionId = rd?.id ?? uuidv7();
    if (rd === null)
      await c.q.query(
        `insert into loyalty.redemptions
           (tenant_id, id, sale_id, customer_id, points, value_minor, currency, balance_after, mode, flags)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'settled_post_hoc', $9::text[])`,
        [
          c.tenantId,
          redemptionId,
          sale.saleId,
          customerId,
          points,
          valueMinor,
          sale.currency,
          balance,
          ["currency_mismatch"],
        ],
      );
    else await addFlags(c, rd.id, ["currency_mismatch"]);
    emitFlagged(
      c,
      { id: redemptionId, customerId, saleId: sale.saleId, points },
      ["currency_mismatch"],
      balance,
      a?.version ?? 1,
      at,
    );
    return 0;
  }

  if (rd !== null && !rd.abandoned) {
    if (!(await markSettled(c, rd.id, "tendered", at))) return rd.points;
    if (rd.valueMinor !== valueMinor || customerMismatch) {
      await addFlags(c, rd.id, ["tender_mismatch"]);
      const a = await loadAccount(c.q, c.tenantId, rd.ownerId);
      emitFlagged(
        c,
        { ...rd, customerId: rd.ownerId },
        ["tender_mismatch"],
        a?.balance ?? 0,
        a?.version ?? 1,
        at,
      );
    }
    return rd.points;
  }

  const account = await loadAccount(c.q, c.tenantId, customerId);
  const balance = account?.balance ?? 0;
  // Lapsed points are taken first, in the same post, so this debit cannot resurrect them (see pendingExpiry).
  // shortcut: a sale completed before a lot lapsed but settled after the sweep does not get that lot back, so the
  // customer can go negative (flagged insufficient_balance for review); add a compensating credit if sync lag grows.
  const expire =
    account?.status === "closed" ? null : await pendingExpiry(c.q, c.tenantId, customerId, at);
  // Flags judge what was spendable, not the raw balance: points already lapsed at the sale time do not count.
  const spendable = balance + (expire?.points ?? 0);
  // The server's own view of the offline cap: the balance as it stood when the window opened, less what any terminal
  // redeemed since (shortcut: the window is pending_ttl_minutes before the sale; tighten when 05c sync lands).
  const since = new Date(at.getTime() - settings.pendingTtlMinutes * 60_000);
  // Net per source (a hold and its release share a source id), so a released hold does not count as spent.
  const spent = await c.q.query<{ n: string }>(
    `select coalesce(sum(greatest(n, 0)), 0)::text as n from (
       select -sum(points) as n from loyalty.points_ledger
       where tenant_id = $1 and customer_id = $2 and entry_kind in ('redeem', 'reverse_redeem') and occurred_at >= $3
       group by source_id) x`,
    [c.tenantId, customerId, since.toISOString()],
  );
  const redeemedSince = Number(spent.rows[0]?.n ?? 0);
  const cap = offlineCap({
    bps: settings.offlineCapBps,
    maxMinor: settings.offlineCapMaxMinor,
    pointValueMinor: settings.pointValueMinor,
    balance: spendable + redeemedSince,
    pending: redeemedSince,
  });
  const flags: Flag[] = [];
  if (account?.status === "closed") flags.push("account_closed");
  if (customerMismatch) flags.push("tender_mismatch");
  if (spendable < points) flags.push("insufficient_balance");
  if (points > cap) flags.push("over_cap");

  const redemptionId = rd?.id ?? uuidv7();
  const posted = await postEntries(c, [
    ...(expire === null ? [] : [expire]),
    {
      id: uuidv7(),
      customerId,
      kind: "redeem",
      points: -points,
      sourceType: "sale",
      sourceId: sale.saleId,
      occurredAt: at,
    },
  ]);
  const a = posted.accounts[0];
  const balanceAfter = a?.balance ?? balance - points;
  const accountVersion = a?.version ?? 1;
  if (expire !== null && a !== undefined && posted.inserted.includes(expire.id))
    emit(
      c,
      PointsExpiredV1,
      customerId,
      { customerId, points: expire.points, balanceAfter: a.balance + points, accountVersion },
      at,
    );
  if (rd === null) {
    await c.q.query(
      `insert into loyalty.redemptions
         (tenant_id, id, sale_id, customer_id, points, value_minor, currency, balance_after, mode, flags)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'settled_post_hoc', $9::text[])`,
      [
        c.tenantId,
        redemptionId,
        sale.saleId,
        customerId,
        points,
        valueMinor,
        sale.currency,
        balanceAfter,
        flags,
      ],
    );
  } else if (flags.length > 0) {
    await addFlags(c, rd.id, flags);
  }
  await markSettled(c, redemptionId, "tendered", at);
  emit(
    c,
    PointsRedeemedV1,
    customerId,
    {
      customerId,
      redemptionId,
      saleId: sale.saleId,
      points,
      valueMinor,
      mode: "settled_post_hoc",
      flags,
      balanceAfter,
      accountVersion,
    },
    at,
  );
  if (flags.length > 0)
    emitFlagged(
      c,
      { id: redemptionId, customerId, saleId: sale.saleId, points },
      flags,
      balanceAfter,
      accountVersion,
      at,
    );
  return points;
}

/** What is still debited for this redemption: its online debit and any post-hoc re-debit, net of earlier restores. */
async function outstandingOf(c: Ctx, rd: RedemptionRef): Promise<number> {
  const r = await c.q.query<{ n: string }>(
    `select coalesce(-sum(points), 0)::text as n from loyalty.points_ledger
     where tenant_id = $1 and customer_id = $2 and entry_kind in ('redeem', 'reverse_redeem') and source_id = any($3::uuid[])`,
    [c.tenantId, rd.customerId, [rd.id, rd.saleId]],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** An erased (closed) account stays at zero: nothing is credited back to it. */
async function isClosed(c: Ctx, customerId: string): Promise<boolean> {
  return (await loadAccount(c.q, c.tenantId, customerId))?.status === "closed";
}

async function creditBack(
  c: Ctx,
  rd: RedemptionRef,
  sourceType: string,
  sourceId: string,
  points: number,
  at: Date,
  settings: Settings | null,
  sourceLine = 0,
): Promise<void> {
  const owner = rd.ownerId ?? rd.customerId;
  const posted = await postEntries(c, [
    {
      id: uuidv7(),
      customerId: owner,
      kind: "reverse_redeem",
      points,
      sourceType,
      sourceId,
      sourceLine,
      occurredAt: at,
      expiresAt: expiryFor(settings, at),
    },
  ]);
  const a = posted.accounts[0];
  if (a === undefined || posted.inserted.length === 0) return;
  emit(
    c,
    PointsReversedV1,
    owner,
    { customerId: owner, kind: "redeem", sourceType, sourceId, points, ...view(a) },
    at,
  );
}

/**
 * Gives back what is still debited for this redemption and records the outcome. The settlement key gates it, so a
 * replay is a no-op. Restored points carry a fresh expiry; a closed (erased) account gets nothing. `voided`: the sale
 * was voided. `abandoned`: the sale never arrived within pending_ttl_minutes.
 */
export async function restoreRedemption(
  c: Ctx,
  rd: RedemptionRef,
  outcome: "voided" | "abandoned",
  at: Date,
  settings: Settings | null,
): Promise<void> {
  // Owner resolved under the lock (not trusted from the caller's earlier read): a merge that committed meanwhile is seen.
  const ownerId = await resolveLocked(c.q, c.tenantId, rd.customerId, [rd.ownerId ?? null]);
  if (!(await markSettled(c, rd.id, outcome, at))) return;
  if (await isClosed(c, ownerId)) return;
  const outstanding = await outstandingOf(c, rd);
  if (outstanding > 0)
    await creditBack(c, { ...rd, ownerId }, outcome, rd.id, outstanding, at, settings);
}

/**
 * A return refunded `refundMinor` to the loyalty tender: gives back floor(points * refund / value), capped by what is
 * still debited. The ledger's replay key (return id) makes a redelivery a no-op.
 * shortcut: floor per return, so many tiny partial returns can under-restore by under 1 point each; make it cumulative
 * if that matters.
 */
export async function restoreForReturn(
  c: Ctx,
  rd: RedemptionRef & { points: number; valueMinor: number },
  returnId: string,
  refundMinor: number,
  at: Date,
  settings: Settings | null,
): Promise<void> {
  if (refundMinor <= 0 || rd.valueMinor <= 0) return;
  const ownerId = await resolveLocked(c.q, c.tenantId, rd.customerId, [rd.ownerId ?? null]);
  if (await isClosed(c, ownerId)) return;
  const points = Math.min(
    await outstandingOf(c, rd),
    Math.floor((rd.points * Math.min(refundMinor, rd.valueMinor)) / rd.valueMinor),
  );
  // Keyed (return, redemption id, line from the return id): outstandingOf sees it, and a redelivery hits the replay key.
  // shortcut: a 31-bit line, so two returns of one redemption collide with odds of 1 in 2^31.
  const line = createHash("sha256").update(returnId).digest().readUInt32BE(0) & 0x7fffffff;
  if (points > 0)
    await creditBack(c, { ...rd, ownerId }, "return", rd.id, points, at, settings, line);
}
