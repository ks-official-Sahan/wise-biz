import type { ExpiryInput } from "./domain/index.ts";
import type { TxHandle } from "@wise-biz/db";

export const ENTRY_KINDS = [
  "earn",
  "redeem",
  "reverse_earn",
  "reverse_redeem",
  "expire",
  "adjust",
  "erase",
  "merge_out",
  "merge_in",
  "roundup",
  "reverse_roundup",
] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export interface LedgerEntry {
  /** UUIDv7. */
  readonly id: string;
  readonly customerId: string;
  readonly kind: EntryKind;
  /** Signed delta; the sign must match the kind (database CHECK). */
  readonly points: number;
  readonly sourceType: string;
  readonly sourceId: string;
  /** Part of the replay key; default 0. */
  readonly sourceLine?: number;
  /** From the source event, never now(). */
  readonly occurredAt: Date;
  /** Only on positive credits. */
  readonly expiresAt?: Date | null;
  readonly actorId?: string | null;
  /** Lifetime moved by this row. Default: points for earn and reverse_earn, else 0. Only merge rows set it. */
  readonly lifetimeDelta?: number;
  /** Carried lots only (merge_in): the credit the points came from. */
  readonly originId?: string | null;
}

export interface AccountState {
  readonly customerId: string;
  readonly balance: number;
  readonly lifetimeEarned: number;
  readonly version: number;
  readonly status: "active" | "closed";
}

export interface PostResult {
  /** Ids of the entries that were new. Empty when everything was a replay. */
  readonly inserted: string[];
  /** Post-update state of every customer that got at least one new entry. */
  readonly accounts: AccountState[];
}

interface Row {
  customer_id: string;
  balance: string;
  lifetime_earned: string;
  version: number;
  status: "active" | "closed";
  inserted: string[];
}

/**
 * The only writer of loyalty.accounts' projection columns. One statement: insert the ledger rows (replays hit the unique
 * key and are skipped), then upsert each affected account with the sum of the rows that were actually new, in customer
 * order so concurrent transactions lock in the same order. Posting the same entries twice moves the balance once.
 * lifetime_earned moves with earn and reverse_earn (and a merge row's lifetimeDelta); an erase or merge_out entry closes the account.
 */
export async function post(
  tx: TxHandle,
  tenantId: string,
  entries: readonly LedgerEntry[],
): Promise<PostResult> {
  if (entries.length === 0) return { inserted: [], accounts: [] };
  const rows = entries.map((e) => ({
    id: e.id,
    customer_id: e.customerId,
    entry_kind: e.kind,
    points: e.points,
    source_type: e.sourceType,
    source_id: e.sourceId,
    source_line: e.sourceLine ?? 0,
    occurred_at: e.occurredAt.toISOString(),
    expires_at: e.expiresAt?.toISOString() ?? null,
    actor_id: e.actorId ?? null,
    lifetime_delta: e.lifetimeDelta ?? null,
    origin_id: e.originId ?? null,
  }));
  const r = await tx.query<Row>(
    `with input as (
       select * from jsonb_to_recordset($2::jsonb) as m(id uuid, customer_id uuid, entry_kind text, points bigint,
         source_type text, source_id uuid, source_line int, occurred_at timestamptz, expires_at timestamptz, actor_id uuid, lifetime_delta bigint, origin_id uuid)
     ), ins as (
       insert into loyalty.points_ledger (tenant_id, id, customer_id, entry_kind, points, source_type, source_id,
         source_line, occurred_at, expires_at, actor_id, lifetime_delta, origin_id)
       select $1, id, customer_id, entry_kind, points, source_type, source_id, source_line, occurred_at, expires_at, actor_id,
         lifetime_delta, origin_id
       from input
       on conflict (tenant_id, source_type, source_id, entry_kind, source_line) do nothing
       returning id, customer_id, entry_kind, points, lifetime_delta
     ), deltas as (
       select customer_id, sum(points) as balance,
         coalesce(sum(coalesce(lifetime_delta, case when entry_kind in ('earn', 'reverse_earn') then points else 0 end)), 0) as lifetime,
         bool_or(entry_kind in ('erase', 'merge_out')) as closes
       from ins group by customer_id
     ), up as (
       insert into loyalty.accounts (tenant_id, customer_id, status, balance, lifetime_earned)
       select $1, customer_id, case when closes then 'closed' else 'active' end, balance, lifetime from deltas
       order by customer_id
       on conflict (tenant_id, customer_id) do update
         set balance = loyalty.accounts.balance + excluded.balance,
           lifetime_earned = loyalty.accounts.lifetime_earned + excluded.lifetime_earned,
           status = case when excluded.status = 'closed' then 'closed' else loyalty.accounts.status end,
           version = loyalty.accounts.version + 1, updated_at = now()
       returning customer_id, balance, lifetime_earned, version, status
     )
     select up.customer_id, up.balance::text, up.lifetime_earned::text, up.version, up.status,
       (select coalesce(array_agg(id::text), '{}') from ins) as inserted
     from up order by up.customer_id`,
    [tenantId, JSON.stringify(rows)],
  );
  return {
    inserted: r.rows[0]?.inserted ?? [],
    accounts: r.rows.map((x) => ({
      customerId: x.customer_id,
      balance: Number(x.balance),
      lifetimeEarned: Number(x.lifetime_earned),
      version: x.version,
      status: x.status,
    })),
  };
}

/**
 * Sets an account's carried part of a point (ADR 0037), creating the account when the change credited no whole point
 * yet. Call under the customer lock, with the value computed from the locked read; the ledger never holds money.
 */
export async function setPending(
  tx: TxHandle,
  tenantId: string,
  customerId: string,
  pendingMinor: number,
): Promise<void> {
  await tx.query(
    `insert into loyalty.accounts (tenant_id, customer_id, status, balance, lifetime_earned, pending_minor)
     values ($1, $2, 'active', 0, 0, $3)
     on conflict (tenant_id, customer_id) do update
       set pending_minor = excluded.pending_minor, version = loyalty.accounts.version + 1, updated_at = now()
       where loyalty.accounts.pending_minor <> excluded.pending_minor`,
    [tenantId, customerId, pendingMinor],
  );
}

/**
 * Inputs of the expiry watermark for each account: E credits expired by `asOf`, C gross debits (redeem, reverse_earn,
 * negative adjust; a restored redemption is a new credit lot, so it is not netted here), X earlier expire rows, and the
 * balance. One aggregate for the whole batch.
 * Call after locking the customers, so a concurrent writer cannot change the answer.
 */
export async function expiryInputs(
  tx: TxHandle,
  tenantId: string,
  customerIds: readonly string[],
  asOf: Date,
): Promise<Map<string, ExpiryInput>> {
  const r = await tx.query<{
    customer_id: string;
    balance: string;
    e: string;
    c: string;
    x: string;
  }>(
    `select a.customer_id, a.balance::text,
       coalesce(sum(l.points) filter (where l.points > 0 and l.expires_at <= $3), 0)::text as e,
       coalesce(-sum(l.points) filter (where l.entry_kind in ('redeem', 'reverse_earn')
         or (l.entry_kind = 'adjust' and l.points < 0)), 0)::text as c,
       coalesce(-sum(l.points) filter (where l.entry_kind = 'expire'), 0)::text as x
     from loyalty.accounts a
     left join loyalty.points_ledger l on l.tenant_id = a.tenant_id and l.customer_id = a.customer_id
     where a.tenant_id = $1 and a.customer_id = any($2::uuid[])
     group by a.customer_id, a.balance`,
    [tenantId, customerIds, asOf.toISOString()],
  );
  return new Map(
    r.rows.map((x) => [
      x.customer_id,
      {
        balance: Number(x.balance),
        expiredCredits: Number(x.e),
        debits: Number(x.c),
        alreadyExpired: Number(x.x),
      },
    ]),
  );
}
