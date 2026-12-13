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
import {
  carryLots,
  earnPointsForLines,
  effectiveBps,
  lineEarnBps,
  operatorSalePoints,
  reversalTarget,
  tierFor,
} from "./domain/index.ts";
import { setPending } from "./ledger.ts";
import {
  findBySale,
  restoreForReturn,
  restoreRedemption,
  settleLoyaltyTender,
} from "./settlement.ts";

import type { Account, Ctx, Settings } from "./ctx.ts";
import type { EarnLine, EarnRule } from "./domain/index.ts";
import type { LedgerEntry } from "./ledger.ts";
import type { TxHandle } from "@wise-biz/db";
import type { PoolClient } from "pg";

export const LOYALTY_CONSUMER = "loyalty.earn";

const EVENTS = [
  "sales.sale.completed@v1",
  "sales.sale.voided@v1",
  "sales.return.completed@v1",
  "customers.customer.erased@v1",
  "customers.customer.merged@v1",
  "catalog.variant.upserted@v1",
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
const isUuid = (x: string) => uuid.safeParse(x).success;
const when = z.iso.datetime({ offset: true });
const tender = z.object({ kind: z.string(), amountMinor: int });

const SaleCompleted = z.object({
  tenantId: uuid,
  data: z.object({
    saleId: uuid,
    customerId: uuid.nullish(),
    currency: z.string(),
    completedAt: when,
    businessDate: z.iso.date().optional(),
    promotionIds: z.array(z.string()).default([]),
    operatorId: uuid.nullish(),
    branchId: uuid.nullish(),
    lines: z.array(z.object({ variantId: z.string().optional(), taxMinor: int, totalMinor: int })),
    tenders: z.array(tender),
    /** Change the customer kept as points (ADR 0037); absent on older events. */
    changeToPointsMinor: int.min(0).default(0),
  }),
});
const VariantUpserted = z.object({
  tenantId: uuid,
  time: when,
  data: z.object({ variantId: z.string(), categoryIds: z.array(z.string()).default([]) }),
});
const SaleVoided = z.object({
  tenantId: uuid,
  data: z.object({ saleId: uuid, voidId: uuid, occurredAt: when }),
});

/** Branch-local month from the sale's businessDate (YYYY-MM-DD); UTC month of `at` when an older event lacks it. */
const monthOf = (businessDate: string | undefined, at: Date) =>
  `${(businessDate ?? at.toISOString()).slice(0, 7)}-01`;

/**
 * Operator points (opt-in): one insert-only operator_activity row per sale, exactly once by the unique key. Skipped
 * when the program is off or the event lacks operator or branch.
 */
async function recordOperatorSale(
  c: Ctx,
  d: z.infer<typeof SaleCompleted>["data"],
  s: Settings | null,
): Promise<void> {
  if (s?.enabled !== true || !s.operatorPointsEnabled || d.operatorId == null || d.branchId == null)
    return;
  const at = new Date(d.completedAt);
  const net = Math.max(
    0,
    d.lines.reduce((sum, l) => sum + l.totalMinor - l.taxMinor, 0),
  );
  const points = operatorSalePoints(net, d.lines.length, {
    minorPerPoint: s.operatorMinorPerPoint,
    upsellLineThreshold: s.upsellLineThreshold,
    upsellBonusPoints: s.upsellBonusPoints,
  });
  await c.q.query(
    `insert into loyalty.operator_activity (tenant_id, id, operator_id, branch_id, kind, sale_id, net_minor, line_count,
       points, occurred_at, month)
     values ($1, $2, $3, $4, 'sale', $5, $6, $7, $8, $9, $10::date) on conflict do nothing`,
    [
      c.tenantId,
      uuidv7(),
      d.operatorId,
      d.branchId,
      d.saleId,
      net,
      d.lines.length,
      points,
      at,
      monthOf(d.businessDate, at),
    ],
  );
}

/**
 * A void counts against the ORIGINAL sale's operator, branch and month (copied from its activity row), so the monthly
 * void rate is "voided sales of that month / sales of that month". Not gated on the current setting: a sale row exists
 * only if the program was on when it sold, and toggling the flag must not drop its void. No row for the sale (program
 * was off, or the void arrived first): nothing is recorded. Points are always 0. Caller holds the per-sale lock.
 */
async function recordOperatorVoid(c: Ctx, d: z.infer<typeof SaleVoided>["data"]): Promise<void> {
  await c.q.query(
    `insert into loyalty.operator_activity (tenant_id, id, operator_id, branch_id, kind, sale_id, net_minor, line_count,
       points, occurred_at, month)
     select tenant_id, $3, operator_id, branch_id, 'void', sale_id, 0, 0, 0, $4, month
       from loyalty.operator_activity where tenant_id = $1 and kind = 'sale' and sale_id = $2
     on conflict do nothing`,
    [c.tenantId, d.saleId, uuidv7(), new Date(d.occurredAt)],
  );
}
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

// ---- catalog.variant.upserted: variant -> category ids, for earn rules ----

/** Last-writer-wins on the event time, so a redelivered or reordered older event never overwrites a newer row. */
async function onVariantUpserted(c: Ctx, payload: unknown): Promise<void> {
  const e = VariantUpserted.parse(payload);
  if (!isUuid(e.data.variantId)) return; // not one of ours: nothing a sale line could match
  await c.q.query(
    `insert into loyalty.variant_categories (tenant_id, variant_id, category_ids, source_time)
     values ($1, $2, $3::uuid[], $4)
     on conflict (tenant_id, variant_id) do update
       set category_ids = excluded.category_ids, source_time = excluded.source_time, updated_at = now()
     where loyalty.variant_categories.source_time <= excluded.source_time`,
    [c.tenantId, e.data.variantId, e.data.categoryIds.filter((x) => isUuid(x)), e.time],
  );
}

/**
 * One rate per sale line: active rules in ONE query (tenant, active: earn_rules_active_uq), then the sale's variants in ONE
 * query (pk). No rules means no projection read. A variant with no projection row earns the base rate (no retro-adjust).
 */
async function rateLines(
  c: Ctx,
  d: z.infer<typeof SaleCompleted>["data"],
  at: Date,
): Promise<EarnLine[]> {
  const nets = d.lines.map((l) => l.totalMinor - l.taxMinor); // signed: a discount line reduces the earn
  const rules = await c.q.query<{
    kind: "category" | "promotion";
    target_id: string;
    multiplier_bps: number;
    starts_at: Date | null;
    ends_at: Date | null;
  }>(
    `select kind, target_id, multiplier_bps, starts_at, ends_at from loyalty.earn_rules
      where tenant_id = $1 and active`,
    [c.tenantId],
  );
  if (rules.rowCount === 0) return nets.map((netMinor) => ({ netMinor, bps: 10_000 }));
  const set: EarnRule[] = rules.rows.map((r) => ({
    kind: r.kind,
    targetId: r.target_id,
    multiplierBps: r.multiplier_bps,
    startsAt: r.starts_at === null ? null : r.starts_at.getTime(),
    endsAt: r.ends_at === null ? null : r.ends_at.getTime(),
  }));
  const ids = [
    ...new Set(
      d.lines.flatMap((l) =>
        l.variantId !== undefined && isUuid(l.variantId) ? [l.variantId] : [],
      ),
    ),
  ];
  const cats = new Map<string, string[]>();
  if (ids.length > 0) {
    const r = await c.q.query<{ variant_id: string; category_ids: string[] }>(
      `select variant_id, category_ids from loyalty.variant_categories
        where tenant_id = $1 and variant_id = any($2::uuid[])`,
      [c.tenantId, ids],
    );
    for (const row of r.rows) cats.set(row.variant_id, row.category_ids);
  }
  const at_ = at.getTime();
  return d.lines.map((l, i) => ({
    netMinor: nets[i] ?? 0,
    bps: lineEarnBps(cats.get(l.variantId ?? "") ?? [], set, d.promotionIds, at_),
  }));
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
  let earnBps: number | null = null;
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
      const lines = await rateLines(c, d, occurredAt);
      earned = earnPointsForLines(lines, bps, settings.earnMinorPerPoint);
      earnBps = effectiveBps(lines);
    }
  }
  // Change to points (ADR 0037): pending + kept, split into whole points and the carried remainder. Credited only while
  // the program is on in the sale's currency and the account is open; otherwise the drawer keeps the cash, nothing more.
  let roundup: { minor: number; points: number; pending: number } | null = null;
  if (
    d.changeToPointsMinor > 0 &&
    customerId !== null &&
    settings?.enabled === true &&
    settings.currency === d.currency
  ) {
    // resolveLocked above holds the customer lock, so the pending read and write below cannot interleave.
    account ??= await loadAccount(c.q, c.tenantId, customerId);
    if (account?.status !== "closed") {
      const total = (account?.pendingMinor ?? 0) + d.changeToPointsMinor;
      roundup = {
        minor: d.changeToPointsMinor,
        points: Math.floor(total / settings.pointValueMinor),
        pending: total % settings.pointValueMinor,
      };
    }
  }
  await c.q.query(
    `insert into loyalty.sale_postings
       (tenant_id, sale_id, customer_id, currency, occurred_at, base_minor, points_earned, redeem_points, redeem_value_minor, earn_bps,
        roundup_minor, roundup_points)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict do nothing`,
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
      earnBps,
      roundup?.minor ?? 0,
      roundup?.points ?? 0,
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

  if (roundup !== null && customerId !== null) {
    if (roundup.points > 0) {
      const id = uuidv7();
      const r = await postEntries(c, [
        {
          id,
          customerId,
          kind: "roundup",
          points: roundup.points,
          sourceType: "sale",
          sourceId: d.saleId,
          occurredAt,
        },
      ]);
      const a = r.accounts[0];
      if (a !== undefined)
        emit(
          c,
          PointsAdjustedV1,
          customerId,
          { customerId, adjustmentId: id, points: roundup.points, ...view(a) },
          occurredAt,
        );
    }
    await setPending(c.q, c.tenantId, customerId, roundup.pending);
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
 * A void hands the kept change back (ADR 0037; a return keeps it). The same money comes off: from pending_minor first,
 * then whole points rounded up, the leftover back into pending_minor. Exactly once by the posting's roundup_voided flag.
 * Runs under the customer lock applyReversal took; the balance may go into debt like any reversal.
 */
async function reverseRoundup(
  c: Ctx,
  voidId: string,
  saleId: string,
  customerId: string | null,
  at: Date,
): Promise<void> {
  const g = await c.q.query<{ minor: string }>(
    `update loyalty.sale_postings set roundup_voided = true
      where tenant_id = $1 and sale_id = $2 and roundup_minor > 0 and not roundup_voided
      returning roundup_minor::text as minor`,
    [c.tenantId, saleId],
  );
  const kept = Number(g.rows[0]?.minor ?? 0);
  if (kept === 0 || customerId === null) return;
  const account = await loadAccount(c.q, c.tenantId, customerId);
  if (account === null || account.status === "closed") return;
  const settings = await loadSettings(c.q, c.tenantId);
  // A credit needed settings, and settings are never deleted.
  if (settings === null) throw new Error("loyalty: settings missing for a credited round-up");
  const left = account.pendingMinor - kept;
  const borrow = left < 0 ? Math.ceil(-left / settings.pointValueMinor) : 0;
  if (borrow > 0) {
    const id = uuidv7();
    const r = await postEntries(c, [
      {
        id,
        customerId,
        kind: "reverse_roundup",
        points: -borrow,
        sourceType: "void",
        sourceId: voidId,
        occurredAt: at,
      },
    ]);
    const a = r.accounts[0];
    if (a !== undefined)
      emit(
        c,
        PointsAdjustedV1,
        customerId,
        { customerId, adjustmentId: id, points: -borrow, ...view(a) },
        at,
      );
  }
  await setPending(c.q, c.tenantId, customerId, left + borrow * settings.pointValueMinor);
}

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
  if (type === "void") await reverseRoundup(c, sourceId, saleId, customerId, at);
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
  const posted = await liveReversal(c, saleId, points);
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
 * How much of a nominal reversal of this sale's earn to post: the earn's points less the part expiry already took, less
 * what earlier reversals posted. Expire rows consume lapsed credits oldest first (expires_at, then entry id), after what
 * debits spent. After a merge the earn sits on a past customer and its live part sits in carried lots (origin_id = the
 * earn row) on the owner: expiry is counted on the original and on every carried lot, each on its own customer's ledger.
 * Taking the expired part again would double-penalise, and reverse_earn also counts in the watermark's C.
 */
async function liveReversal(c: Ctx, saleId: string, nominal: number): Promise<number> {
  // Rows: the earn (unique per sale: replay key) and its carried lots (points_ledger_origin_idx). Per row, on its own
  // customer: credits ahead of it, gross debits, expired, and this sale's reverse_earn rows posted there. posted_all spans customers.
  const r = await c.q.query<{
    points: string;
    before: string;
    c: string;
    x: string;
    posted: string;
    posted_all: string;
    earn_points: string | null;
  }>(
    `with earn as (
       select id, points from loyalty.points_ledger
       where tenant_id = $1 and source_type = 'sale' and source_id = $2 and entry_kind = 'earn'
     ), lots as (
       select e.id, e.customer_id, e.points, e.expires_at from loyalty.points_ledger e
       where e.tenant_id = $1 and e.expires_at is not null
         and (e.id in (select id from earn) or e.origin_id in (select id from earn))
     ), rev as (
       select l.customer_id, l.points from loyalty.earn_reversals r
       join loyalty.points_ledger l on l.tenant_id = r.tenant_id and l.source_type = r.source_type
         and l.source_id = r.source_id and l.entry_kind = 'reverse_earn'
       where r.tenant_id = $1 and r.sale_id = $2
     )
     select e.points::text,
       coalesce(sum(l.points) filter (where l.points > 0 and (l.expires_at, l.id) < (e.expires_at, e.id)), 0)::text as before,
       coalesce(-sum(l.points) filter (where l.entry_kind in ('redeem', 'reverse_earn')
         or (l.entry_kind = 'adjust' and l.points < 0)), 0)::text as c,
       coalesce(-sum(l.points) filter (where l.entry_kind = 'expire'), 0)::text as x,
       (select coalesce(-sum(points), 0) from rev where customer_id = e.customer_id)::text as posted,
       (select coalesce(-sum(points), 0) from rev)::text as posted_all,
       (select points from earn)::text as earn_points
     from lots e
     join loyalty.points_ledger l on l.tenant_id = $1 and l.customer_id = e.customer_id
     group by e.id, e.customer_id, e.points, e.expires_at`,
    [c.tenantId, saleId],
  );
  if (r.rows.length === 0) return nominal; // the earn never expires
  let expiredPart = 0;
  for (const row of r.rows) {
    const [lot, before, debits, expired, posted] = [
      row.points,
      row.before,
      row.c,
      row.x,
      row.posted,
    ].map(Number) as [number, number, number, number, number];
    const others = debits - posted;
    const earlierExpired = Math.min(expired, Math.max(0, before - others));
    expiredPart += Math.min(
      Math.max(0, lot - Math.max(0, others - before)),
      expired - earlierExpired,
    );
  }
  const posted = Number(r.rows[0]?.posted_all ?? 0);
  return Math.min(nominal, Math.max(0, Number(r.rows[0]?.earn_points ?? 0) - expiredPart - posted));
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
 * Open lots (carryLots) each become a merge_in with the lot's expires_at and origin_id (lifetime on line 0 only); a source in
 * debt moves one merge_in with the debt and no expiry.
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
  const outId = uuidv7();
  const base = { sourceType: "merge", sourceId, occurredAt: at } as const;
  // Credits and everything that consumed them (every debit, the pending expire included), read before posting.
  const lots = points > 0 ? await openLots(c, sourceId, -(expire?.points ?? 0)) : [];
  // Lots must account for every point; a drift would silently drop expiry dates.
  const lotSum = lots.reduce((n, l) => n + l.points, 0);
  if (lots.length > 0 && lotSum !== points)
    throw new Error(`loyalty merge: open lots ${String(lotSum)} != balance ${String(points)}`);
  const ins: LedgerEntry[] = (
    lots.length > 0 ? lots : [{ originId: null, points, expiresAt: null }]
  ).map((l, i) => ({
    ...base,
    id: uuidv7(),
    customerId: targetId,
    kind: "merge_in",
    points: l.points,
    sourceLine: i,
    expiresAt: l.expiresAt,
    originId: l.originId,
    lifetimeDelta: i === 0 ? source.lifetimeEarned : 0,
  }));
  const inId = ins[0]?.id ?? outId;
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
    ...(points === 0 && source.lifetimeEarned === 0 ? [] : ins),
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
  // The carried part of a point moves as money; what adds up to whole points converts now (ADR 0037).
  if (source.pendingMinor > 0) {
    const total = (target?.pendingMinor ?? 0) + source.pendingMinor;
    const settings = await loadSettings(c.q, c.tenantId);
    const pv = settings?.enabled === true ? settings.pointValueMinor : 0;
    const whole = pv > 0 ? Math.floor(total / pv) : 0;
    if (whole > 0) {
      const id = uuidv7();
      const r = await postEntries(c, [
        { ...base, id, customerId: targetId, kind: "roundup", points: whole },
      ]);
      const a = r.accounts[0];
      if (a !== undefined)
        emit(
          c,
          PointsAdjustedV1,
          targetId,
          { customerId: targetId, adjustmentId: id, points: whole, ...view(a) },
          at,
        );
    }
    await setPending(c.q, c.tenantId, targetId, total - whole * pv);
    await setPending(c.q, c.tenantId, sourceId, 0);
  }
}

/** Open lots of an account (credits less what was consumed oldest-expiry first), each with its root origin. */
async function openLots(
  c: Ctx,
  customerId: string,
  pendingExpire: number,
): Promise<{ originId: string; points: number; expiresAt: Date | null }[]> {
  const r = await c.q.query<{
    id: string;
    points: string;
    expires_at: Date | null;
    origin_id: string | null;
    consumed: string;
  }>(
    `select id, points::text, expires_at, origin_id,
       (select coalesce(-sum(points), 0) from loyalty.points_ledger
         where tenant_id = $1 and customer_id = $2 and points < 0)::text as consumed
     from loyalty.points_ledger where tenant_id = $1 and customer_id = $2 and points > 0`,
    [c.tenantId, customerId],
  );
  const origin = new Map(r.rows.map((x) => [x.id, x.origin_id ?? x.id]));
  const consumed = Number(r.rows[0]?.consumed ?? 0) + pendingExpire;
  return carryLots(
    r.rows.map((x) => ({ id: x.id, points: Number(x.points), expiresAt: x.expires_at })),
    consumed,
  ).map((l) => ({ ...l, originId: origin.get(l.originId) ?? l.originId }));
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
  if ((account?.pendingMinor ?? 0) > 0) await setPending(c.q, c.tenantId, customerId, 0);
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
          const sale = SaleCompleted.parse(event.payload).data;
          await lockSale(withTiers, sale.saleId);
          await recordOperatorSale(c, sale, settings);
          await onSaleCompleted(withTiers, event.payload, settings);
          await appendOutbox(c.q, withTiers.out);
          return;
        }
        case "sales.sale.voided":
        case "sales.return.completed": {
          const withTiers = { ...c, tiers: await loadTiers(c.q, c.tenantId) };
          if (event.type === "sales.sale.voided") {
            // Per-sale lock before the lookup: a concurrent sale.completed for the same sale commits first.
            const v = SaleVoided.parse(event.payload).data;
            await lockSale(c, v.saleId);
            await recordOperatorVoid(c, v);
          }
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
        case "catalog.variant.upserted": {
          await onVariantUpserted(c, event.payload);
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
