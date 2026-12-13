import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";

import { reconcileTenant } from "./application/reconcile.ts";
import { finishRefund } from "./application/refunds.ts";
import { SYSTEM_ACTOR, addEvent, auditEntry, paymentsEvent } from "./application/shared.ts";
import { IntentCanceledV1, ReconIssueOpenedV1 } from "./events.ts";

import type { Ctx } from "./application/shared.ts";
import type { TxHandle } from "@wise-biz/db";
import type { GatewayAdapter, SettlementLine } from "@wise-biz/payments-adapters/gateway";
import type pg from "pg";

export interface JobDeps {
  /** wb_worker pool: scans across tenants; writes run tenant-scoped (column grants in the migration). */
  readonly pool: pg.Pool;
  readonly gateway: GatewayAdapter;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  /** Failure log by ids only. Defaults to one JSON line on stderr. */
  readonly logger?: { error(obj: object, msg?: string): void };
}

const BATCH = 200;
export const MAX_REFUND_ATTEMPTS = 10;

const defaultLogger = {
  error: (obj: object, msg?: string) =>
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`),
};

const ctxFor = (d: JobDeps, tenantId: string, job: string): Ctx => ({
  tenantId,
  requestId: `job-${job}`,
  now: d.now(),
  ids: d.ids,
  actor: { type: "system", id: SYSTEM_ACTOR },
});
const tenantOf = (ctx: Ctx) => ({ tenantId: ctx.tenantId, requestId: ctx.requestId });
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Index: intents_expiry_idx (partial, by deadline). Exported so the plan test checks the real text. */
export const EXPIRY_SCAN_SQL = `select tenant_id, id, provider_ref from payments.intents
  where state in ('created', 'pending') and expires_at < $1 and not (id = any($3::uuid[]))
  order by expires_at limit $2`;

/** Index: refunds_pending_idx (partial, by created_at). */
export const REFUND_SCAN_SQL = `select tenant_id, id, intent_id, amount_minor::text as amount_minor, currency, attempts
  from payments.refunds where state = 'pending' and attempts < $3 and not (id = any($2::uuid[]))
  order by created_at limit $1`;

/**
 * Cancels intents past `expires_at` at the gateway, then marks them canceled (guarded, failure_code 'expired').
 * A late success after this is a late_capture (refunded by the webhook path). Returns how many it canceled.
 */
export async function runExpiry(deps: JobDeps): Promise<number> {
  const log = deps.logger ?? defaultLogger;
  const skip: string[] = [];
  let done = 0;
  for (;;) {
    const due = await deps.pool.query<{
      tenant_id: string;
      id: string;
      provider_ref: string | null;
    }>(EXPIRY_SCAN_SQL, [deps.now(), BATCH, skip]);
    for (const { tenant_id: tenantId, id, provider_ref: ref } of due.rows) {
      try {
        if (ref !== null) await deps.gateway.cancel(ref);
        const ctx = ctxFor(deps, tenantId, "expiry");
        done += await withTenantTx(deps.pool, tenantOf(ctx), async (tx) => {
          const u = await tx.query<{
            order_id: string | null;
            amount_minor: string;
            currency: string;
          }>(
            `update payments.intents set state = 'canceled', failure_code = 'expired', version = version + 1, updated_at = $3
              where tenant_id = $1 and id = $2 and state in ('created', 'pending') and expires_at < $3
              returning order_id, amount_minor::text as amount_minor, currency`,
            [tenantId, id, ctx.now],
          );
          const r = u.rows[0];
          if (r === undefined) return 0;
          await addEvent(tx, ctx, id, "canceled", null, { failureCode: "expired" });
          await appendAudit(tx, [
            auditEntry(ctx, "payments.intent.expired", "payments.intent", id, {
              state: "canceled",
            }),
          ]);
          await appendOutbox(tx, [
            paymentsEvent(IntentCanceledV1, ctx, id, {
              intentId: id,
              orderId: r.order_id,
              amountMinor: Number(r.amount_minor),
              currency: r.currency,
              failureCode: "expired",
              state: "canceled",
            }),
          ]);
          return 1;
        });
      } catch (err) {
        skip.push(id);
        log.error(
          { job: "payments-expiry", tenant_id: tenantId, intent_id: id, error: msg(err) },
          "payments expiry: failed",
        );
      }
    }
    if (due.rows.length < BATCH) break;
  }
  return done;
}

interface RefundRow {
  tenant_id: string;
  id: string;
  intent_id: string;
  amount_minor: string;
  currency: string;
  attempts: number;
}

/**
 * Sends queued refunds to the gateway (idempotency key = refund id), outside any tx, then records the outcome.
 * A failed refund gives its amount back to the intent under the row lock. After 10 failed attempts it stays pending.
 */
export async function runRefunds(deps: JobDeps): Promise<number> {
  const log = deps.logger ?? defaultLogger;
  const skip: string[] = [];
  let done = 0;
  for (;;) {
    const due = await deps.pool.query<RefundRow>(REFUND_SCAN_SQL, [
      BATCH,
      skip,
      MAX_REFUND_ATTEMPTS,
    ]);
    // One read tx per tenant for the provider refs of all its refunds (index: intents_pkey).
    const byTenant = new Map<string, RefundRow[]>();
    for (const r of due.rows) byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), r]);
    for (const [tenantId, rows] of byTenant) {
      const refs = new Map<string, string | null>();
      try {
        const ctx = ctxFor(deps, tenantId, "refunds");
        const res = await withTenantTx(deps.pool, tenantOf(ctx), (tx) =>
          tx.query<{ id: string; provider_ref: string | null }>(
            `select id, provider_ref from payments.intents where tenant_id = $1 and id = any($2::uuid[])`,
            [tenantId, rows.map((r) => r.intent_id)],
          ),
        );
        for (const i of res.rows) refs.set(i.id, i.provider_ref);
      } catch (err) {
        for (const r of rows) skip.push(r.id);
        log.error(
          { job: "payments-refunds", tenant_id: tenantId, error: msg(err) },
          "payments refunds: read failed",
        );
        continue;
      }
      for (const r of rows) {
        try {
          done += await processRefund(deps, r, refs.get(r.intent_id) ?? null, log);
        } catch (err) {
          skip.push(r.id);
          log.error(
            { job: "payments-refunds", tenant_id: tenantId, refund_id: r.id, error: msg(err) },
            "payments refunds: write failed",
          );
        }
      }
    }
    if (due.rows.length < BATCH) break;
  }
  return done;
}

async function processRefund(
  deps: JobDeps,
  r: RefundRow,
  providerRef: string | null,
  log: { error(obj: object, msg?: string): void },
): Promise<number> {
  const amountMinor = Number(r.amount_minor);
  let outcome: "succeeded" | "failed" | "retry" = "retry";
  let refundRef: string | null = null;
  if (providerRef !== null) {
    try {
      const res = await deps.gateway.refund({
        providerRef,
        amountMinor,
        currency: r.currency,
        idempotencyKey: r.id,
      });
      if (res.state !== "pending") outcome = res.state;
      refundRef = res.refundRef;
    } catch (err) {
      log.error(
        { job: "payments-refunds", tenant_id: r.tenant_id, refund_id: r.id, error: msg(err) },
        "payments refunds: gateway call failed",
      );
    }
  } else outcome = "failed";

  const ctx = ctxFor(deps, r.tenant_id, "refunds");
  return withTenantTx(deps.pool, tenantOf(ctx), async (tx) => {
    // Lock order matches the manual refund command: intent row first, then the refund row.
    await tx.query(`select 1 from payments.intents where tenant_id = $1 and id = $2 for update`, [
      r.tenant_id,
      r.intent_id,
    ]);
    const cur = await tx.query<{ attempts: number }>(
      `select attempts from payments.refunds where tenant_id = $1 and id = $2 and state = 'pending' for update`,
      [r.tenant_id, r.id],
    );
    const attempts = cur.rows[0]?.attempts;
    if (attempts === undefined) return 0; // someone else finished it
    // Never fail a refund the gateway may still hold: after the cap it stays `pending` with the amount reserved,
    // off the scan, for reconciliation (P2-08d). Releasing it could refund the same money twice.
    const final = outcome === "retry" ? null : outcome;
    if (final === null) {
      await tx.query(
        `update payments.refunds set attempts = attempts + 1, refund_ref = coalesce($4, refund_ref), updated_at = $3
          where tenant_id = $1 and id = $2 and state = 'pending'`,
        [r.tenant_id, r.id, ctx.now, refundRef],
      );
      if (attempts + 1 >= MAX_REFUND_ATTEMPTS) {
        log.error(
          { job: "payments-refunds", tenant_id: r.tenant_id, refund_id: r.id },
          "payments refunds: retries exhausted, left pending for reconciliation",
        );
        await openStuckRefundIssue(tx, ctx, r, amountMinor);
      }
      return 0;
    }
    await finishRefund(
      tx,
      ctx,
      { id: r.id, intentId: r.intent_id, amountMinor, currency: r.currency },
      final,
      refundRef,
    );
    return 1;
  });
}

/** One `refund_stuck` issue per refund (subject = refund id), with its audit row and event, in the caller's tx. */
async function openStuckRefundIssue(
  tx: TxHandle,
  ctx: Ctx,
  r: { tenant_id: string; id: string; intent_id: string; currency: string },
  amountMinor: number,
): Promise<void> {
  const id = ctx.ids.uuidv7();
  const o = await tx.query(
    `insert into payments.recon_issues (tenant_id, id, kind, subject_id, intent_id, expected_minor, currency,
       status, created_at, updated_at, version)
     values ($1, $2, 'refund_stuck', $3, $4, $5, $6, 'open', $7, $7, 1)
     on conflict (tenant_id, kind, subject_id) do nothing`,
    [r.tenant_id, id, r.id, r.intent_id, amountMinor, r.currency, ctx.now],
  );
  if (o.rowCount !== 1) return;
  await appendAudit(tx, [
    auditEntry(ctx, "payments.recon_issue.opened", "payments.recon_issue", id, {
      kind: "refund_stuck",
      intentId: r.intent_id,
      expectedMinor: amountMinor,
      currency: r.currency,
    }),
  ]);
  await appendOutbox(tx, [
    paymentsEvent(ReconIssueOpenedV1, ctx, id, {
      issueId: id,
      kind: "refund_stuck",
      intentId: r.intent_id,
    }),
  ]);
}

const DAY_MS = 86_400_000;
const ROUTE_BATCH = 1000;

const okText = (s: unknown, min: number): boolean =>
  typeof s === "string" && s.length >= min && s.length <= 200;
/** Trust boundary: a gateway line that would break the tenant tx (or the evidence CHECKs) is dropped and counted. */
function validLine(l: { readonly [K in keyof SettlementLine]?: unknown }): l is SettlementLine {
  return (
    (l.kind === "capture" || l.kind === "refund") &&
    okText(l.lineId, 1) &&
    okText(l.providerRef, 1) &&
    okText(l.reference, 0) &&
    (l.refundRef === undefined || okText(l.refundRef, 0)) &&
    typeof l.amountMinor === "number" &&
    Number.isSafeInteger(l.amountMinor) &&
    l.amountMinor > 0 &&
    typeof l.currency === "string" &&
    /^[A-Z]{3}$/.test(l.currency) &&
    l.settledAt instanceof Date &&
    Number.isFinite(l.settledAt.getTime())
  );
}

/**
 * Imports one UTC day of the gateway's settlement report and reconciles it per tenant (ADR 0032, P2-08d).
 * The account is platform-wide: lines are routed to tenants by gateway reference (payments.tenants_for_refs); a line
 * no intent holds is an orphan, counted and logged as a count only, never stored. The gateway call runs outside any
 * tx; each tenant then gets one tx. Idempotent, so an hourly run is safe. Returns the number of tenants it changed.
 */
export async function runSettlement(deps: JobDeps, opts: { day?: string } = {}): Promise<number> {
  const gw = deps.gateway;
  if (gw.settlements === undefined) return 0;
  const log = deps.logger ?? defaultLogger;
  const day = opts.day ?? new Date(deps.now().getTime() - DAY_MS).toISOString().slice(0, 10);
  const fromMs = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(fromMs)) throw new RangeError("day must be YYYY-MM-DD");
  const from = new Date(fromMs);
  const to = new Date(fromMs + DAY_MS);

  const all = await gw.settlements(from, to);
  const lines = all.filter(validLine);
  if (lines.length < all.length)
    log.error(
      { job: "payments-settlement", day, invalid_lines: all.length - lines.length },
      "payments settlement: invalid lines",
    );
  const tenantOfRef = new Map<string, string>();
  const refs = [...new Set(lines.map((l) => l.providerRef))];
  for (let i = 0; i < refs.length; i += ROUTE_BATCH) {
    // Function reads intents_provider_ref_key; outside any tx (it sets a tx-local setting).
    const r = await deps.pool.query<{ provider_ref: string; tenant_id: string }>(
      "select provider_ref, tenant_id from payments.tenants_for_refs($1, $2::text[])",
      [gw.provider, refs.slice(i, i + ROUTE_BATCH)],
    );
    for (const row of r.rows) tenantOfRef.set(row.provider_ref, row.tenant_id);
  }
  const byTenant = new Map<string, SettlementLine[]>();
  let orphans = 0;
  for (const l of lines) {
    const t = tenantOfRef.get(l.providerRef);
    if (t === undefined) orphans += 1;
    else {
      const list = byTenant.get(t);
      if (list === undefined) byTenant.set(t, [l]);
      else list.push(l);
    }
  }
  if (orphans > 0)
    log.error(
      { job: "payments-settlement", day, orphan_lines: orphans },
      "payments settlement: orphan lines",
    );

  // Tenants with captures or refunds in the day but no line at all still need the missing pass.
  // Tenant ids only (SECURITY DEFINER); wb_worker has no cross-tenant read of card or auth columns.
  const due = await deps.pool.query<{ tenant_id: string }>(
    "select t as tenant_id from payments.tenants_to_settle($1, $2, $3) t",
    [gw.provider, from, to],
  );
  const tenants = new Set([...byTenant.keys(), ...due.rows.map((r) => r.tenant_id)]);

  let changed = 0;
  for (const tenantId of tenants) {
    try {
      const ctx = ctxFor(deps, tenantId, "settlement");
      const res = await withTenantTx(deps.pool, tenantOf(ctx), (tx) =>
        reconcileTenant(
          tx,
          ctx,
          { provider: gw.provider, day, from, to },
          byTenant.get(tenantId) ?? [],
        ),
      );
      if (res.dropped > 0)
        log.error(
          { job: "payments-settlement", tenant_id: tenantId, day, dropped_lines: res.dropped },
          "payments settlement: line ids held by another tenant",
        );
      if (res.changed) changed += 1;
    } catch (err) {
      log.error(
        { job: "payments-settlement", tenant_id: tenantId, day, error: msg(err) },
        "payments settlement: tenant failed",
      );
    }
  }
  return changed;
}

/** Offline window (offline-sync.md): a terminal capture no sale claimed by then is a reconciliation issue. */
export const UNCLAIMED_AFTER_MS = 72 * 3_600_000;
const UNCLAIMED_CATCH_UP_DAYS = 30;

/**
 * Opens one `unclaimed_capture` issue per terminal capture no sale claimed within 72 h (captured 72 h–33 days ago,
 * so a worker outage up to 30 days is caught up; the hourly run overlaps, and the unique key makes it idempotent).
 * Never refunds: the shopper may have the goods. Returns how many issues it opened.
 */
export async function runUnclaimed(deps: JobDeps): Promise<number> {
  const log = deps.logger ?? defaultLogger;
  const to = new Date(deps.now().getTime() - UNCLAIMED_AFTER_MS);
  // 30 days back (the definer's cap), so captures missed while the worker was down still get an issue.
  const from = new Date(to.getTime() - UNCLAIMED_CATCH_UP_DAYS * DAY_MS);
  // Tenant ids only (SECURITY DEFINER, intents_unclaimed_idx); outside any tx (it sets a tx-local setting).
  const due = await deps.pool.query<{ tenant_id: string }>(
    "select t as tenant_id from payments.tenants_with_unclaimed($1, $2) t",
    [from, to],
  );
  let opened = 0;
  for (const { tenant_id: tenantId } of due.rows) {
    try {
      const ctx = ctxFor(deps, tenantId, "unclaimed");
      opened += await withTenantTx(deps.pool, tenantOf(ctx), async (tx) => {
        // for share: a late claim waits for this tx, then its resolve sees the issue (no orphan open issue).
        const c = await tx.query<{ id: string; captured_minor: string; currency: string }>(
          `select i.id, i.captured_minor::text as captured_minor, i.currency from payments.intents i
            where i.tenant_id = $1 and i.state = 'succeeded' and i.terminal_id is not null and i.sale_id is null
              and i.captured_at >= $2 and i.captured_at < $3
              and not exists (select 1 from payments.recon_issues q
                               where q.tenant_id = i.tenant_id and q.kind = 'unclaimed_capture' and q.subject_id = i.id)
            for share of i`,
          [tenantId, from, to],
        );
        if (c.rows.length === 0) return 0;
        const o = await tx.query<{
          id: string;
          intent_id: string;
          expected_minor: string;
          currency: string;
        }>(
          `insert into payments.recon_issues (tenant_id, id, kind, subject_id, intent_id, expected_minor, currency,
             status, created_at, updated_at, version)
           select $1, a.id, 'unclaimed_capture', a.intent_id, a.intent_id, a.expected, a.currency, 'open', $2, $2, 1
             from unnest($3::uuid[], $4::uuid[], $5::bigint[], $6::text[]) as a(id, intent_id, expected, currency)
           on conflict (tenant_id, kind, subject_id) do nothing
           returning id, intent_id, expected_minor::text as expected_minor, currency`,
          [
            tenantId,
            ctx.now,
            c.rows.map(() => ctx.ids.uuidv7()),
            c.rows.map((r) => r.id),
            c.rows.map((r) => r.captured_minor),
            c.rows.map((r) => r.currency),
          ],
        );
        if (o.rows.length === 0) return 0;
        await appendAudit(
          tx,
          o.rows.map((r) =>
            auditEntry(ctx, "payments.recon_issue.opened", "payments.recon_issue", r.id, {
              kind: "unclaimed_capture",
              intentId: r.intent_id,
              expectedMinor: Number(r.expected_minor),
              currency: r.currency,
            }),
          ),
        );
        await appendOutbox(
          tx,
          o.rows.map((r) =>
            paymentsEvent(ReconIssueOpenedV1, ctx, r.id, {
              issueId: r.id,
              kind: "unclaimed_capture",
              intentId: r.intent_id,
            }),
          ),
        );
        return o.rows.length;
      });
    } catch (err) {
      log.error(
        { job: "payments-unclaimed", tenant_id: tenantId, error: msg(err) },
        "payments unclaimed: tenant failed",
      );
    }
  }
  return opened;
}
