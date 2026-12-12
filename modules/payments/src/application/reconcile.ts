import { appendAudit, appendOutbox } from "@wise-biz/db";

import { SettlementReconciledV1 } from "../events.ts";

import { finishRefund } from "./refunds.ts";
import { auditEntry, paymentsEvent } from "./shared.ts";

import type { Ctx } from "./shared.ts";
import type { TxHandle } from "@wise-biz/db";
import type { SettlementLine } from "@wise-biz/payments-adapters/gateway";

export interface ReconcileEnv {
  readonly provider: string;
  /** YYYY-MM-DD (UTC). The missing pass looks at captures and refunds inside [from, to). */
  readonly day: string;
  readonly from: Date;
  readonly to: Date;
}

type Kind =
  | "missing_capture"
  | "missing_refund"
  | "unexpected_capture"
  | "unexpected_refund"
  | "amount_mismatch"
  | "refund_state_mismatch";

interface Issue {
  kind: Kind;
  subject: string;
  intentId: string | null;
  expected: number | null;
  settled: number | null;
  currency: string | null;
}

interface IntentR {
  id: string;
  provider_ref: string;
  currency: string;
  captured_minor: string;
}
interface RefundR {
  id: string;
  intent_id: string;
  amount_minor: string;
  currency: string;
  state: "pending" | "succeeded" | "failed";
  refund_ref: string | null;
  reason: string;
}

/**
 * Reconciles one tenant's share of a settlement report against its intents and refunds, in the caller's tenant tx.
 * Lines match by gateway reference, never by date. Money is never changed: a mismatch opens an issue; the only state
 * change is finishing a `pending` refund the gateway really performed. Every query is set-based (arrays of ids).
 * `changed` is true when anything changed (lines, projections, refunds, issues); then audit + outbox are written too.
 * `dropped` counts lines whose line id another tenant already holds (a gateway bug): they are left out of every match.
 */
export async function reconcileTenant(
  tx: TxHandle,
  ctx: Ctx,
  env: ReconcileEnv,
  lines: readonly SettlementLine[],
): Promise<{ changed: boolean; dropped: number }> {
  const t = ctx.tenantId;
  const issues = new Map<string, Issue>();
  const flagged = new Set<string>();
  const raise = (i: Issue, lineIds: readonly string[] = []) => {
    issues.set(`${i.kind}:${i.subject}`, i);
    for (const l of lineIds) flagged.add(l);
  };
  let changed = 0;
  let dropped = 0;

  if (lines.length > 0) {
    // Index: intents_provider_ref_key.
    const intentRows = await tx.query<IntentR>(
      `select id, provider_ref, currency, captured_minor::text as captured_minor from payments.intents
        where tenant_id = $1 and provider = $2 and provider_ref = any($3::text[])`,
      [t, env.provider, [...new Set(lines.map((l) => l.providerRef))]],
    );
    const byRef = new Map(intentRows.rows.map((i) => [i.provider_ref, i]));
    const byId = new Map(intentRows.rows.map((i) => [i.id, i]));
    const ours = lines.filter((l) => byRef.has(l.providerRef));
    // Index: refunds_intent_idx.
    const refundRows = await tx.query<RefundR>(
      `select id, intent_id, amount_minor::text as amount_minor, currency, state, refund_ref, reason
         from payments.refunds where tenant_id = $1 and intent_id = any($2::uuid[])`,
      [t, intentRows.rows.map((i) => i.id)],
    );
    const refundsOf = new Map<string, RefundR[]>();
    for (const r of refundRows.rows) {
      const list = refundsOf.get(r.intent_id);
      if (list === undefined) refundsOf.set(r.intent_id, [r]);
      else list.push(r);
    }
    const refundFor = (l: SettlementLine, intentId: string): RefundR | undefined => {
      const rs = refundsOf.get(intentId) ?? [];
      return (
        rs.find((r) => r.id === l.reference) ??
        (l.refundRef === undefined ? undefined : rs.find((r) => r.refund_ref === l.refundRef))
      );
    };
    const refundIdOf = (l: SettlementLine): string | null =>
      l.kind === "refund" ? (refundFor(l, byRef.get(l.providerRef)?.id ?? "")?.id ?? null) : null;

    // 1. Evidence rows. UNIQUE (provider, line_id) makes a re-import a no-op.
    const ins = await tx.query(
      `insert into payments.settlement_lines (tenant_id, id, provider, line_id, kind, provider_ref, refund_ref, reference,
         amount_minor, currency, settled_at, intent_id, refund_id, imported_at)
       select $1, a.id, $2, a.line_id, a.kind, a.provider_ref, a.refund_ref, a.reference, a.amount_minor, a.currency,
              a.settled_at, a.intent_id, a.refund_id, $3
         from unnest($4::uuid[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::bigint[], $11::text[],
                     $12::timestamptz[], $13::uuid[], $14::uuid[])
              as a(id, line_id, kind, provider_ref, refund_ref, reference, amount_minor, currency, settled_at, intent_id, refund_id)
       on conflict do nothing`,
      [
        t,
        env.provider,
        ctx.now,
        ours.map(() => ctx.ids.uuidv7()),
        ours.map((l) => l.lineId),
        ours.map((l) => l.kind),
        ours.map((l) => l.providerRef),
        ours.map((l) => l.refundRef ?? null),
        ours.map((l) => l.reference),
        ours.map((l) => l.amountMinor),
        ours.map((l) => l.currency),
        ours.map((l) => l.settledAt),
        ours.map((l) => byRef.get(l.providerRef)?.id ?? null),
        ours.map(refundIdOf),
      ],
    );
    changed += ins.rowCount ?? 0;
    // Authoritative line ids (a re-run keeps the first import's id). Index: settlement_lines_line_key.
    const idRows = await tx.query<{ id: string; line_id: string }>(
      `select id, line_id from payments.settlement_lines where tenant_id = $1 and provider = $2 and line_id = any($3::text[])`,
      [t, env.provider, ours.map((l) => l.lineId)],
    );
    const lineDbId = new Map(idRows.rows.map((r) => [r.line_id, r.id]));
    // A line id held by another tenant is invisible here (RLS): leave it out of every match, count it, flag it.
    const mine = ours.filter((l) => lineDbId.has(l.lineId));
    dropped = ours.length - mine.length;
    for (const l of ours) if (!lineDbId.has(l.lineId)) flagged.add(l.lineId);

    // 2. Captures: projection = sum of the intent's capture lines (all days); compare with what the webhook captured.
    const capIds = [
      ...new Set(
        mine.filter((l) => l.kind === "capture").map((l) => byRef.get(l.providerRef)?.id ?? ""),
      ),
    ];
    if (capIds.length > 0) {
      // Index: settlement_lines_intent_idx.
      const sums = await tx.query<{ intent_id: string; sum: string; currencies: string[] }>(
        `select intent_id, sum(amount_minor)::text as sum, array_agg(distinct currency::text) as currencies
           from payments.settlement_lines where tenant_id = $1 and kind = 'capture' and intent_id = any($2::uuid[])
          group by intent_id`,
        [t, capIds],
      );
      const upd = await tx.query(
        `update payments.intents i set settled_minor = a.s
           from unnest($2::uuid[], $3::bigint[]) as a(id, s)
          where i.tenant_id = $1 and i.id = a.id and i.settled_minor <> a.s`,
        [t, sums.rows.map((s) => s.intent_id), sums.rows.map((s) => s.sum)],
      );
      changed += upd.rowCount ?? 0;
      for (const s of sums.rows) {
        const intent = byId.get(s.intent_id);
        if (intent === undefined) continue;
        const captured = Number(intent.captured_minor);
        const total = Number(s.sum);
        // The gateway took the captured currency; a mismatch/late capture refund records it (intents keep the asked one).
        const cur =
          (refundsOf.get(intent.id) ?? []).find(
            (r) => r.reason === "mismatch" || r.reason === "late_capture",
          )?.currency ?? intent.currency;
        const ids = mine
          .filter((l) => l.kind === "capture" && l.providerRef === intent.provider_ref)
          .map((l) => l.lineId);
        const base = { subject: intent.id, intentId: intent.id, settled: total, currency: cur };
        if (captured === 0) raise({ ...base, kind: "unexpected_capture", expected: 0 }, ids);
        else if (total !== captured || s.currencies.length !== 1 || s.currencies[0] !== cur)
          raise({ ...base, kind: "amount_mismatch", expected: captured }, ids);
      }
    }

    // 3. Refunds: our id (the idempotency key) first, then the gateway's refund ref, within the same intent.
    const toFinish: { r: RefundR; ref: string | null }[] = [];
    const settledRefunds = new Set<string>();
    for (const l of mine.filter((x) => x.kind === "refund")) {
      const intent = byRef.get(l.providerRef);
      const r = intent === undefined ? undefined : refundFor(l, intent.id);
      if (intent === undefined) continue;
      if (r === undefined) {
        raise(
          {
            kind: "unexpected_refund",
            subject: lineDbId.get(l.lineId) ?? "",
            intentId: intent.id,
            expected: null,
            settled: l.amountMinor,
            currency: l.currency,
          },
          [l.lineId],
        );
        continue;
      }
      settledRefunds.add(r.id);
      const base = {
        subject: r.id,
        intentId: intent.id,
        expected: Number(r.amount_minor),
        settled: l.amountMinor,
        currency: r.currency,
      };
      if (r.state === "failed") raise({ ...base, kind: "refund_state_mismatch" }, [l.lineId]);
      else if (Number(r.amount_minor) !== l.amountMinor || r.currency !== l.currency)
        raise({ ...base, kind: "amount_mismatch" }, [l.lineId]);
      else if (r.state === "pending") toFinish.push({ r, ref: l.refundRef ?? null });
    }
    if (toFinish.length > 0) {
      // Same lock order as the refund worker: intent rows first (sorted), then each refund row inside finishRefund.
      await tx.query(
        `select 1 from payments.intents where tenant_id = $1 and id = any($2::uuid[]) order by id for update`,
        [t, [...new Set(toFinish.map((f) => f.r.intent_id))]],
      );
      for (const { r, ref } of toFinish) {
        const done = await finishRefund(
          tx,
          ctx,
          {
            id: r.id,
            intentId: r.intent_id,
            amountMinor: Number(r.amount_minor),
            currency: r.currency,
          },
          "succeeded",
          ref,
        );
        if (done) changed += 1;
      }
    }
    if (settledRefunds.size > 0) {
      const u = await tx.query(
        `update payments.refunds set settled_at = $3 where tenant_id = $1 and id = any($2::uuid[]) and settled_at is null`,
        [t, [...settledRefunds], ctx.now],
      );
      changed += u.rowCount ?? 0;
    }
  }

  // 4. Missing pass for the day. Index: intents_captured_idx; refunds_unsettled_idx (small unsettled set) + intents_pkey.
  const mc = await tx.query<{ id: string; currency: string; captured_minor: string }>(
    `select id, currency, captured_minor::text as captured_minor from payments.intents
      where tenant_id = $1 and provider = $2 and captured_at >= $3 and captured_at < $4 and settled_minor = 0`,
    [t, env.provider, env.from, env.to],
  );
  for (const i of mc.rows)
    raise({
      kind: "missing_capture",
      subject: i.id,
      intentId: i.id,
      expected: Number(i.captured_minor),
      settled: 0,
      currency: i.currency,
    });
  const mr = await tx.query<{
    id: string;
    intent_id: string;
    amount_minor: string;
    currency: string;
  }>(
    `select r.id, r.intent_id, r.amount_minor::text as amount_minor, r.currency
       from payments.refunds r join payments.intents i on i.tenant_id = r.tenant_id and i.id = r.intent_id
      where r.tenant_id = $1 and i.provider = $2 and r.state = 'succeeded' and r.settled_at is null
        and r.updated_at >= $3 and r.updated_at < $4`,
    [t, env.provider, env.from, env.to],
  );
  for (const r of mr.rows)
    raise({
      kind: "missing_refund",
      subject: r.id,
      intentId: r.intent_id,
      expected: Number(r.amount_minor),
      settled: 0,
      currency: r.currency,
    });

  // 5. Issues: one row per (tenant, kind, subject), so a re-run opens nothing twice.
  const list = [...issues.values()];
  let issuesOpened = 0;
  if (list.length > 0) {
    const o = await tx.query(
      `insert into payments.recon_issues (tenant_id, id, kind, subject_id, intent_id, expected_minor, settled_minor, currency,
         status, created_at, updated_at, version)
       select $1, a.id, a.kind, a.subject, a.intent_id, a.expected, a.settled, a.currency, 'open', $2, $2, 1
         from unnest($3::uuid[], $4::text[], $5::uuid[], $6::uuid[], $7::bigint[], $8::bigint[], $9::text[])
              as a(id, kind, subject, intent_id, expected, settled, currency)
       on conflict (tenant_id, kind, subject_id) do nothing`,
      [
        t,
        ctx.now,
        list.map(() => ctx.ids.uuidv7()),
        list.map((i) => i.kind),
        list.map((i) => i.subject),
        list.map((i) => i.intentId),
        list.map((i) => i.expected),
        list.map((i) => i.settled),
        list.map((i) => i.currency),
      ],
    );
    issuesOpened = o.rowCount ?? 0;
    changed += issuesOpened;
  }
  // Open missing_* issues whose subject got settled by a later report.
  for (const sql of [
    `update payments.recon_issues q set status = 'resolved', note = 'settled later', resolved_at = $2, updated_at = $2, version = q.version + 1
       from payments.intents i where q.tenant_id = $1 and q.status = 'open' and q.kind = 'missing_capture'
        and i.tenant_id = q.tenant_id and i.id = q.subject_id and i.settled_minor > 0`,
    `update payments.recon_issues q set status = 'resolved', note = 'settled later', resolved_at = $2, updated_at = $2, version = q.version + 1
       from payments.refunds r where q.tenant_id = $1 and q.status = 'open' and q.kind = 'missing_refund'
        and r.tenant_id = q.tenant_id and r.id = q.subject_id and r.settled_at is not null`,
  ]) {
    const u = await tx.query(sql, [t, ctx.now]);
    changed += u.rowCount ?? 0;
  }

  if (changed === 0) return { changed: false, dropped };
  const data = {
    day: env.day,
    provider: env.provider,
    lines: lines.length,
    matched: lines.filter((l) => !flagged.has(l.lineId)).length,
    issuesOpened,
  };
  const id = ctx.ids.uuidv7();
  await appendAudit(tx, [
    auditEntry(ctx, "payments.settlement.reconciled", "payments.settlement", id, data),
  ]);
  await appendOutbox(tx, [paymentsEvent(SettlementReconciledV1, ctx, id, data)]);
  return { changed: true, dropped };
}
