import { DomainError } from "@wise-biz/errors";

import { ReconIssueResolvedV1 } from "../events.ts";

import { decodeCursor, toCtx } from "./intents.ts";
import { auditEntry, conflict, notFound, paymentsEvent } from "./shared.ts";

import type { IssueListQueryT, IssueView, ReconDay, ResolveBody } from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";

const DAY_MS = 86_400_000;

interface IssueRow {
  id: string;
  kind: IssueView["kind"];
  subject_id: string;
  intent_id: string | null;
  expected_minor: string | null;
  settled_minor: string | null;
  currency: string | null;
  status: "open" | "resolved";
  note: string | null;
  resolved_at: Date | null;
  created_at: Date;
  version: number;
}

const ISSUE_COLS = `id, kind, subject_id, intent_id, expected_minor::text as expected_minor,
  settled_minor::text as settled_minor, currency, status, note, resolved_at, created_at, version`;

const num = (v: string | null): number | null => (v === null ? null : Number(v));

const toIssue = (r: IssueRow): IssueView => ({
  id: r.id,
  kind: r.kind,
  subjectId: r.subject_id,
  intentId: r.intent_id,
  expectedMinor: num(r.expected_minor),
  settledMinor: num(r.settled_minor),
  currency: r.currency,
  status: r.status,
  note: r.note,
  resolvedAt: r.resolved_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(),
  version: r.version,
});

/**
 * Per-currency day report for intents captured that day (UTC). One tx, three set-based CTEs.
 * Index: intents_captured_idx; settlement_lines_intent_idx; recon_issues_intent_idx; settlement_lines_settled_idx.
 */
export async function reconciliationDay(
  tx: TxHandle,
  tenantId: string,
  day: string,
): Promise<ReconDay> {
  const fromMs = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(fromMs) || new Date(fromMs).toISOString().slice(0, 10) !== day)
    throw new DomainError("VALIDATION_FAILED", "invalid request", {
      fieldErrors: [{ path: "day", message: "day must be a real YYYY-MM-DD date" }],
    });
  const from = new Date(fromMs);
  const to = new Date(fromMs + DAY_MS);
  const r = await tx.query<{
    currency: string;
    n: string;
    captured: string;
    settled_n: string;
    settled: string;
    refunds: string;
    issues: string;
  }>(
    `with d as (
       select id, currency, captured_minor, settled_minor from payments.intents
        where tenant_id = $1 and captured_at >= $2 and captured_at < $3),
     rl as (
       select l.intent_id, sum(l.amount_minor) as m from payments.settlement_lines l
        where l.tenant_id = $1 and l.kind = 'refund' and l.intent_id in (select id from d) group by l.intent_id),
     oi as (
       select q.intent_id, count(*) as n from payments.recon_issues q
        where q.tenant_id = $1 and q.status = 'open' and q.intent_id in (select id from d) group by q.intent_id)
     select d.currency, count(*)::text as n, coalesce(sum(d.captured_minor), 0)::text as captured,
            (count(*) filter (where d.settled_minor > 0))::text as settled_n,
            coalesce(sum(d.settled_minor), 0)::text as settled,
            coalesce(sum(rl.m), 0)::text as refunds, coalesce(sum(oi.n), 0)::text as issues
       from d left join rl on rl.intent_id = d.id left join oi on oi.intent_id = d.id
      group by d.currency order by d.currency`,
    [tenantId, from, to],
  );
  const last = await tx.query<{ at: Date | null }>(
    `select max(imported_at) as at from payments.settlement_lines where tenant_id = $1 and settled_at >= $2 and settled_at < $3`,
    [tenantId, from, to],
  );
  return {
    day,
    lastImportedAt: last.rows[0]?.at?.toISOString() ?? null,
    currencies: r.rows.map((x) => ({
      currency: x.currency,
      captured: { count: Number(x.n), minor: Number(x.captured) },
      settled: { count: Number(x.settled_n), minor: Number(x.settled) },
      refundsSettledMinor: Number(x.refunds),
      issuesOpen: Number(x.issues),
    })),
  };
}

/** Keyset page by id. Index: recon_issues_list_idx (tenant_id, status, id) with a status, else the primary key. */
export async function listIssues(
  tx: TxHandle,
  tenantId: string,
  q: IssueListQueryT,
): Promise<{ items: IssueView[]; nextCursor: string | null }> {
  const r = await tx.query<IssueRow>(
    `select ${ISSUE_COLS} from payments.recon_issues
      where tenant_id = $1 and ($2::text is null or status = $2) and ($3::uuid is null or id > $3)
      order by id limit $4`,
    [tenantId, q.status ?? null, q.after === undefined ? null : decodeCursor(q.after), q.limit + 1],
  );
  const items = r.rows.slice(0, q.limit).map(toIssue);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      r.rows.length > q.limit && last !== undefined
        ? Buffer.from(last.id, "utf8").toString("base64url")
        : null,
  };
}

/** Marks an open issue resolved. Compare-and-set on status (and version when given); 409 if already resolved. */
export async function resolveIssueCommand(
  tx: TxHandle,
  c: CommandContext,
  id: string,
  input: ResolveBody,
): Promise<CommandResult> {
  const ctx = toCtx(c);
  const u = await tx.query<IssueRow>(
    `update payments.recon_issues set status = 'resolved', note = $3, resolved_by = $4, resolved_at = $5, updated_at = $5,
            version = version + 1
      where tenant_id = $1 and id = $2 and status = 'open' and ($6::int is null or version = $6)
      returning ${ISSUE_COLS}`,
    [ctx.tenantId, id, input.note, ctx.actor.id, ctx.now, input.version ?? null],
  );
  const row = u.rows[0];
  if (row === undefined) {
    const ex = await tx.query(
      `select 1 from payments.recon_issues where tenant_id = $1 and id = $2`,
      [ctx.tenantId, id],
    );
    if (ex.rowCount === 0) throw notFound();
    throw conflict("issue is already resolved or changed");
  }
  return {
    status: 200,
    body: toIssue(row),
    audit: [
      auditEntry(ctx, "payments.recon_issue.resolved", "payments.recon_issue", id, {
        kind: row.kind,
        status: "resolved",
      }),
    ],
    events: [
      paymentsEvent(ReconIssueResolvedV1, ctx, id, {
        issueId: id,
        kind: row.kind,
        intentId: row.intent_id,
      }),
    ],
  };
}
