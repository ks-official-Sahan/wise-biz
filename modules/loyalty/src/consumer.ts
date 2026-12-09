import {
  PointsAdjustedV1,
  PointsEarnedV1,
  PointsExpiredV1,
  PointsReversedV1,
} from "@wise-biz/contracts";
import { appendOutbox } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { z } from "zod";

import {
  emit,
  expiryFor,
  loadAccount,
  loadSettings,
  loadTiers,
  lockCustomer,
  lockSale,
  pendingExpiry,
  postEntries,
  resolveLocked,
  syncTier,
  view,
} from "./ctx.ts";
import { earnPoints, reversalTarget, tierFor } from "./domain/index.ts";
import {
  findBySale,
  restoreForReturn,
  restoreRedemption,
  settleLoyaltyTender,
} from "./settlement.ts";

import type { Account, Ctx, Settings } from "./ctx.ts";
import type { TxHandle } from "@wise-biz/db";
import type { PoolClient } from "pg";

export const LOYALTY_CONSUMER = "loyalty.earn";

const EVENTS = [
  "sales.sale.completed@v1",
  "sales.sale.voided@v1",
  "sales.return.completed@v1",
  "customers.customer.erased@v1",
  "customers.customer.merged@v1",
] as const;

export interface LoyaltyConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: { readonly type: string; readonly payload: unknown },
    ctx: { readonly client: PoolClient },
  ) => Promise<void>;
}

// ---- tolerant readers of the producer events (consumer-driven: no import of the sales or customers modules) ----

const int = z.number().int();
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const when = z.iso.datetime({ offset: true });
const tender = z.object({ kind: z.string(), amountMinor: int });

const SaleCompleted = z.object({
  tenantId: uuid,
  data: z.object({
    saleId: uuid,
    customerId: uuid.nullish(),
    currency: z.string(),
    completedAt: when,
    lines: z.array(z.object({ taxMinor: int, totalMinor: int })),
    tenders: z.array(tender),
  }),
});
const SaleVoided = z.object({
  tenantId: uuid,
  data: z.object({ saleId: uuid, voidId: uuid, occurredAt: when }),
});
const ReturnCompleted = z.object({
  tenantId: uuid,
  data: z.object({
    returnId: uuid,
    saleId: uuid.nullable(),
    occurredAt: when,
    lines: z.array(z.object({ saleLine: int.nullable(), refundMinor: int, taxMinor: int })),
    tenders: z.array(tender).default([]),
  }),
});
const CustomerErased = z.object({ tenantId: uuid, data: z.object({ customerId: uuid }) });
const CustomerMerged = z.object({
  tenantId: uuid,
  data: z.object({ customerId: uuid, intoId: uuid, mergedAt: when }),
});

/** What is parked while its sale has not landed: just enough to apply the reversal later. */
const Parked = z.object({ occurredAt: when, refundMinor: int, loyaltyRefundMinor: int.default(0) });

interface Posting {
  customerId: string | null;
  pointsEarned: number;
  baseMinor: number;
}

// ---- sale.completed ----

async function onSaleCompleted(c: Ctx, payload: unknown, settings: Settings | null): Promise<void> {
  const d = SaleCompleted.parse(payload).data;
  const seen = await c.q.query(
    "select 1 from loyalty.sale_postings where tenant_id = $1 and sale_id = $2",
    [c.tenantId, d.saleId],
  );
  if (seen.rowCount === 1) return; // redelivery

  const occurredAt = new Date(d.completedAt);
  const baseMinor = Math.max(
    0,
    d.lines.reduce((s, l) => s + l.totalMinor - l.taxMinor, 0),
  );
  // A sale for a merged-away id lands on the target (locks both, so a merge in flight is seen).
  const customerId =
    d.customerId == null
      ? null
      : await resolveLocked(c.q, c.tenantId, d.customerId, [
          (await findBySale(c, d.saleId))?.ownerId ?? null,
        ]);
  const redeemValue = d.tenders
    .filter((t) => t.kind === "loyalty")
    .reduce((s, t) => s + t.amountMinor, 0);
  const redeemPoints =
    settings !== null && redeemValue > 0
      ? await settleLoyaltyTender(
          c,
          { saleId: d.saleId, customerId, currency: d.currency, occurredAt },
          redeemValue,
          settings,
        )
      : 0;

  let earned = 0;
  let account: Account | null = null;
  if (
    customerId !== null &&
    settings?.enabled === true &&
    settings.currency === d.currency &&
    baseMinor > 0
  ) {
    await lockCustomer(c.q, c.tenantId, customerId);
    account = await loadAccount(c.q, c.tenantId, customerId);
    if (account?.status !== "closed") {
      // Tier BEFORE this sale: derived from lifetime_earned as it stands now.
      const bps = tierFor(account?.lifetimeEarned ?? 0, c.tiers)?.multiplierBps ?? 10_000;
      earned = earnPoints(baseMinor, bps, settings.earnMinorPerPoint);
    }
  }
  await c.q.query(
    `insert into loyalty.sale_postings
       (tenant_id, sale_id, customer_id, currency, occurred_at, base_minor, points_earned, redeem_points, redeem_value_minor)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing`,
    [
      c.tenantId,
      d.saleId,
      customerId,
      d.currency,
      occurredAt.toISOString(),
      baseMinor,
      earned,
      redeemPoints,
      redeemValue,
    ],
  );

  if (earned > 0 && customerId !== null && settings !== null) {
    const expiresAt = expiryFor(settings, occurredAt);
    const r = await postEntries(c, [
      {
        id: uuidv7(),
        customerId,
        kind: "earn",
        points: earned,
        sourceType: "sale",
        sourceId: d.saleId,
        occurredAt,
        expiresAt,
      },
    ]);
    const a = r.accounts[0];
    if (a !== undefined) {
      emit(
        c,
        PointsEarnedV1,
        customerId,
        { customerId, saleId: d.saleId, points: earned, ...view(a) },
        occurredAt,
      );
      await syncTier(c, a, account?.tierId ?? null);
    }
  }

  // A void or return that arrived first was parked: apply it now, so delivery order never changes the result.
  const posting: Posting = { customerId, pointsEarned: earned, baseMinor };
  const parked = await c.q.query<{
    source_type: "void" | "return";
    source_id: string;
    payload: unknown;
  }>(
    `delete from loyalty.pending_reversals where tenant_id = $1 and sale_id = $2
       returning source_type, source_id, payload`,
    [c.tenantId, d.saleId],
  );
  const order = [...parked.rows].sort((x, y) =>
    x.source_type === y.source_type
      ? x.source_id.localeCompare(y.source_id)
      : x.source_type.localeCompare(y.source_type),
  );
  for (const p of order) {
    const v = Parked.parse(p.payload);
    await applyReversal(
      c,
      p.source_type,
      p.source_id,
      d.saleId,
      posting,
      v.refundMinor,
      v.loyaltyRefundMinor,
      new Date(v.occurredAt),
    );
  }
}

// ---- void / return ----

/**
 * Takes points back for a void (everything not yet reversed) or a return (cumulative floor over the sale's refunded
 * basis, so partial returns in any order sum to the exact total). Gated by the earn_reversals key, so a replay is a no-op.
 * The balance may go negative (debt): never clamped, so balance still equals the ledger sum.
 */
async function applyReversal(
  c: Ctx,
  type: "void" | "return",
  sourceId: string,
  saleId: string,
  posting: Posting,
  refundMinor: number,
  loyaltyRefundMinor: number,
  at: Date,
): Promise<void> {
  // The earn sits on the id that was current at the sale; a merge since moved those points, so reverse on the owner.
  // shortcut: a merged earn's expiry lot is not tracked on the target (liveReversal finds no lot and takes the nominal).
  const rd = type === "void" || loyaltyRefundMinor > 0 ? await findBySale(c, saleId) : null;
  // Resolve under the lock (resolve, lock, re-resolve): a merge that commits between read and lock is seen, so the
  // write never lands on a closed source. The restore functions re-resolve their own owner the same way.
  const customerId =
    posting.customerId === null
      ? null
      : await resolveLocked(c.q, c.tenantId, posting.customerId, [rd?.ownerId ?? null]);
  if (customerId === null && rd !== null) await resolveLocked(c.q, c.tenantId, rd.customerId);
  if (rd !== null) {
    const settings = await loadSettings(c.q, c.tenantId);
    if (type === "void") await restoreRedemption(c, rd, "voided", at, settings);
    else await restoreForReturn(c, rd, sourceId, loyaltyRefundMinor, at, settings);
  }
  if (customerId === null || posting.pointsEarned === 0) return;
  const account = await loadAccount(c.q, c.tenantId, customerId);
  if (account === null || account.status === "closed") return;
  const sums = await c.q.query<{ reversed: string; refunded: string }>(
    `select coalesce(sum(points), 0)::text as reversed,
            coalesce(sum(refund_minor) filter (where source_type = 'return'), 0)::text as refunded
       from loyalty.earn_reversals where tenant_id = $1 and sale_id = $2`,
    [c.tenantId, saleId],
  );
  const reversed = Number(sums.rows[0]?.reversed ?? 0);
  const refunded = Number(sums.rows[0]?.refunded ?? 0);
  const points =
    type === "void"
      ? posting.pointsEarned - reversed
      : Math.max(
          0,
          reversalTarget(posting.pointsEarned, refunded + refundMinor, posting.baseMinor) -
            reversed,
        );
  const gate = await c.q.query(
    `insert into loyalty.earn_reversals (tenant_id, source_type, source_id, sale_id, refund_minor, points)
     values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
    [c.tenantId, type, sourceId, saleId, type === "void" ? posting.baseMinor : refundMinor, points],
  );
  if (gate.rowCount !== 1 || points === 0) return;
  // Lapsed points go first: reverse_earn is a debit (it grows the watermark's C), so posted alone it would shrink the later
  // sweep's need and resurrect them. A separate post in the same transaction, because liveReversal must see the expire row.
  const expire = await pendingExpiry(c.q, c.tenantId, customerId, at);
  if (expire !== null) {
    const x = await postEntries(c, [expire]);
    const xa = x.accounts[0];
    if (xa !== undefined && x.inserted.includes(expire.id))
      emit(c, PointsExpiredV1, customerId, { customerId, points: expire.points, ...view(xa) }, at);
  }
  // earn_reversals keeps the nominal points (the cumulative floor); the ledger takes only what expiry has not.
  const posted = await liveReversal(c, customerId, saleId, points);
  if (posted === 0) return;
  const r = await postEntries(c, [
    {
      id: uuidv7(),
      customerId,
      kind: "reverse_earn",
      points: -posted,
      sourceType: type,
      sourceId,
      occurredAt: at,
    },
  ]);
  const a = r.accounts[0];
  if (a === undefined) return;
  emit(
    c,
    PointsReversedV1,
    customerId,
    { customerId, kind: "earn", sourceType: type, sourceId, points: -posted, ...view(a) },
    at,
  );
  await syncTier(c, a, account.tierId);
}

/**
 * How much of a nominal reversal of this sale's earn to post: the earn's points less the part expiry already took
 * (expire rows consume lapsed credits oldest first (expires_at, then entry id), after what debits spent), less what earlier reversals posted.
 * Taking the expired part again would double-penalise, and reverse_earn also counts in the watermark's C.
 */
async function liveReversal(
  c: Ctx,
  customerId: string,
  saleId: string,
  nominal: number,
): Promise<number> {
  const r = await c.q.query<{
    points: string;
    before: string;
    c: string;
    x: string;
    posted: string;
  }>(
    `select e.points::text,
       coalesce(sum(l.points) filter (where l.points > 0 and (l.expires_at, l.id) < (e.expires_at, e.id)), 0)::text as before,
       coalesce(-sum(l.points) filter (where l.entry_kind in ('redeem', 'reverse_earn')
         or (l.entry_kind = 'adjust' and l.points < 0)), 0)::text as c,
       coalesce(-sum(l.points) filter (where l.entry_kind = 'expire'), 0)::text as x,
       coalesce(-sum(l.points) filter (where l.entry_kind = 'reverse_earn' and exists (
         select 1 from loyalty.earn_reversals r where r.tenant_id = l.tenant_id and r.sale_id = $3
           and r.source_type = l.source_type and r.source_id = l.source_id)), 0)::text as posted
     from loyalty.points_ledger e
     join loyalty.points_ledger l on l.tenant_id = e.tenant_id and l.customer_id = e.customer_id
     where e.tenant_id = $1 and e.source_type = 'sale' and e.source_id = $3 and e.entry_kind = 'earn'
       and e.customer_id = $2 and e.expires_at is not null
     group by e.points, e.expires_at, e.id`,
    [c.tenantId, customerId, saleId],
  );
  const row = r.rows[0];
  if (row === undefined) return nominal; // the earn never expires
  const [earn, before, debits, expired, posted] = [
    row.points,
    row.before,
    row.c,
    row.x,
    row.posted,
  ].map(Number) as [number, number, number, number, number];
  const others = debits - posted;
  const earlierExpired = Math.min(expired, Math.max(0, before - others));
  const expiredPart = Math.min(
    Math.max(0, earn - Math.max(0, others - before)),
    expired - earlierExpired,
  );
  return Math.min(nominal, Math.max(0, earn - expiredPart - posted));
}

async function findPosting(c: Ctx, saleId: string): Promise<Posting | null> {
  const r = await c.q.query<{ customer_id: string | null; points: string; base: string }>(
    `select customer_id, points_earned::text as points, base_minor::text as base
       from loyalty.sale_postings where tenant_id = $1 and sale_id = $2`,
    [c.tenantId, saleId],
  );
  const p = r.rows[0];
  return p === undefined
    ? null
    : { customerId: p.customer_id, pointsEarned: Number(p.points), baseMinor: Number(p.base) };
}

async function park(
  c: Ctx,
  type: "void" | "return",
  sourceId: string,
  saleId: string,
  v: z.input<typeof Parked>,
): Promise<void> {
  await c.q.query(
    `insert into loyalty.pending_reversals (tenant_id, source_type, source_id, sale_id, payload)
     values ($1, $2, $3, $4, $5::jsonb) on conflict do nothing`,
    [c.tenantId, type, sourceId, saleId, JSON.stringify(v)],
  );
}

async function onSaleVoided(c: Ctx, payload: unknown): Promise<void> {
  const d = SaleVoided.parse(payload).data;
  await lockSale(c, d.saleId);
  const posting = await findPosting(c, d.saleId);
  if (posting === null) {
    await park(c, "void", d.voidId, d.saleId, { occurredAt: d.occurredAt, refundMinor: 0 });
    return;
  }
  await applyReversal(c, "void", d.voidId, d.saleId, posting, 0, 0, new Date(d.occurredAt));
}

async function onReturnCompleted(c: Ctx, payload: unknown): Promise<void> {
  const d = ReturnCompleted.parse(payload).data;
  if (d.saleId === null) return; // no sale to trace the points to: documented loss
  const refundMinor = Math.max(
    0,
    d.lines.reduce((s, l) => (l.saleLine === null ? s : s + l.refundMinor - l.taxMinor), 0),
  );
  const loyaltyRefundMinor = d.tenders
    .filter((t) => t.kind === "loyalty")
    .reduce((s, t) => s + t.amountMinor, 0);
  await lockSale(c, d.saleId);
  const posting = await findPosting(c, d.saleId);
  if (posting === null) {
    await park(c, "return", d.returnId, d.saleId, {
      occurredAt: d.occurredAt,
      refundMinor,
      loyaltyRefundMinor,
    });
    return;
  }
  await applyReversal(
    c,
    "return",
    d.returnId,
    d.saleId,
    posting,
    refundMinor,
    loyaltyRefundMinor,
    new Date(d.occurredAt),
  );
}

// ---- customer.merged ----

/**
 * The source's points move to the target: a merge_out on the source (closes it) and a merge_in on the target, same
 * source_type 'merge' and source id (the source customer), so the ledger's replay key makes a redelivery a no-op; the alias
 * row is the first gate. Balance and lifetime move; lapsed points are expired first so they are not carried over.
 * shortcut: moved points lose their expiry dates (merge_in has none); store a per-lot carry-over if tenants expire points.
 */
async function onCustomerMerged(c: Ctx, payload: unknown): Promise<void> {
  const { customerId: sourceId, intoId, mergedAt } = CustomerMerged.parse(payload).data;
  const at = new Date(mergedAt);
  // The target may itself have been merged since: resolve to where its points live now. Source, into and target are all
  // locked in sorted order before any alias write (the order every other writer uses), so no deadlock and no interleave.
  const targetId = await resolveLocked(c.q, c.tenantId, intoId, [sourceId]);
  if (targetId === sourceId) return;
  const gate = await c.q.query(
    `insert into loyalty.customer_aliases (tenant_id, source_id, target_id, merged_at)
     values ($1, $2, $3, $4) on conflict do nothing`,
    [c.tenantId, sourceId, targetId, at.toISOString()],
  );
  if (gate.rowCount !== 1) return; // redelivery
  // Earlier aliases that pointed at the source now point at the target: reads stay one lookup.
  await c.q.query(
    "update loyalty.customer_aliases set target_id = $3 where tenant_id = $1 and target_id = $2",
    [c.tenantId, sourceId, targetId],
  );
  const source = await loadAccount(c.q, c.tenantId, sourceId);
  if (source === null || source.status === "closed") return;
  const target = await loadAccount(c.q, c.tenantId, targetId);
  if (target?.status === "closed") return; // erased target: the customers module refuses this merge
  const expire = await pendingExpiry(c.q, c.tenantId, sourceId, at);
  const points = source.balance + (expire?.points ?? 0);
  const [outId, inId] = [uuidv7(), uuidv7()];
  const base = { sourceType: "merge", sourceId, occurredAt: at } as const;
  const posted = await postEntries(c, [
    ...(expire === null ? [] : [expire]),
    {
      ...base,
      id: outId,
      customerId: sourceId,
      kind: "merge_out",
      points: -points,
      lifetimeDelta: -source.lifetimeEarned,
    },
    ...(points === 0 && source.lifetimeEarned === 0
      ? []
      : ([
          {
            ...base,
            id: inId,
            customerId: targetId,
            kind: "merge_in",
            points,
            lifetimeDelta: source.lifetimeEarned,
          },
        ] as const)),
  ]);
  const byId = new Map(posted.accounts.map((a) => [a.customerId, a]));
  const src = byId.get(sourceId);
  if (src !== undefined && expire !== null && posted.inserted.includes(expire.id))
    emit(
      c,
      PointsExpiredV1,
      sourceId,
      {
        customerId: sourceId,
        points: expire.points,
        ...view(src),
        balanceAfter: src.balance + points,
      },
      at,
    );
  if (points !== 0) {
    const tgt = byId.get(targetId);
    if (src !== undefined)
      emit(
        c,
        PointsAdjustedV1,
        sourceId,
        { customerId: sourceId, adjustmentId: outId, points: -points, ...view(src) },
        at,
      );
    if (tgt !== undefined)
      emit(
        c,
        PointsAdjustedV1,
        targetId,
        { customerId: targetId, adjustmentId: inId, points, ...view(tgt) },
        at,
      );
  }
  const tgt = byId.get(targetId);
  if (tgt !== undefined) await syncTier(c, tgt, target?.tierId ?? null);
}

// ---- customer.erased ----

async function onCustomerErased(c: Ctx, payload: unknown, at: Date): Promise<void> {
  const { customerId } = CustomerErased.parse(payload).data;
  await lockCustomer(c.q, c.tenantId, customerId);
  const account = await loadAccount(c.q, c.tenantId, customerId);
  const balance = account?.balance ?? 0;
  const r = await postEntries(c, [
    {
      id: uuidv7(),
      customerId,
      kind: "erase",
      points: -balance,
      sourceType: "customer",
      sourceId: customerId,
      occurredAt: at,
    },
  ]);
  const a = r.accounts[0];
  if (a === undefined || balance === 0) return;
  emit(
    c,
    PointsAdjustedV1,
    customerId,
    { customerId, adjustmentId: r.inserted[0], points: -balance, ...view(a) },
    at,
  );
}

/**
 * Earns, reverses and erases loyalty points from the sales and customers events. Each event is applied in the bus's
 * transaction (RLS has the event's tenant); the sale_postings row, the earn_reversals key and the ledger's replay key
 * make a redelivery a no-op. Events can arrive in any order: a void or return before its sale is parked in
 * pending_reversals and applied when the sale lands. Outbox events are written in the same transaction.
 */
export function createLoyaltyConsumer(): LoyaltyConsumer {
  return {
    name: LOYALTY_CONSUMER,
    events: EVENTS,
    maxAttempts: 8,
    handle: async (event, ctx) => {
      const env = z
        .object({ tenantId: uuid, id: z.string().optional(), time: when.optional() })
        .parse(event.payload);
      const c: Ctx = {
        q: ctx.client as unknown as TxHandle,
        tenantId: env.tenantId,
        correlationId: env.id ?? LOYALTY_CONSUMER,
        out: [],
        tiers: [],
      };
      switch (event.type) {
        case "sales.sale.completed": {
          const settings = await loadSettings(c.q, c.tenantId);
          const withTiers = { ...c, tiers: await loadTiers(c.q, c.tenantId) };
          // Per-sale lock first, then customer locks in sorted order inside (lockCustomers): the same order as void and return.
          await lockSale(withTiers, SaleCompleted.parse(event.payload).data.saleId);
          await onSaleCompleted(withTiers, event.payload, settings);
          await appendOutbox(c.q, withTiers.out);
          return;
        }
        case "sales.sale.voided":
        case "sales.return.completed": {
          const withTiers = { ...c, tiers: await loadTiers(c.q, c.tenantId) };
          await (event.type === "sales.sale.voided" ? onSaleVoided : onReturnCompleted)(
            withTiers,
            event.payload,
          );
          await appendOutbox(c.q, withTiers.out);
          return;
        }
        case "customers.customer.merged": {
          const withTiers = { ...c, tiers: await loadTiers(c.q, c.tenantId) };
          await onCustomerMerged(withTiers, event.payload);
          await appendOutbox(c.q, withTiers.out);
          return;
        }
        case "customers.customer.erased": {
          await onCustomerErased(c, event.payload, new Date(env.time ?? Date.now()));
          await appendOutbox(c.q, c.out);
          return;
        }
        default:
          return;
      }
    },
  };
}
