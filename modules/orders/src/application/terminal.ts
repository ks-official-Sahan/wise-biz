import { appendAudit, appendOutbox } from "@wise-biz/db";

import { QuoteRedeemedV1 } from "../events.ts";

import { loadLines } from "./lines.ts";
import { advanceOrderCommand, completeOrderCommand, COLS } from "./orders.ts";
import { COLS as QUOTE_COLS, effective, getQuote, loadRow } from "./quotes.ts";
import { conflict, notFound, orderRef, ordersEvent, quoteRef, today } from "./shared.ts";

import type { LineView } from "./lines.ts";
import type { OrderRow } from "./orders.ts";
import type { QuoteRow } from "./quotes.ts";
import type { OrdersDeps, OperatorPort } from "../port.ts";
import type { OrdersCtx } from "./shared.ts";
import type {
  AdvanceOrderCommand,
  CompleteOrderCommand,
  RedeemQuoteCommand,
} from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandResult } from "@wise-biz/module-kit";

/** What the till's commands need from sync's verified terminal (structural, so modules never import each other). */
export interface TerminalOrderContext {
  readonly tenantId: string;
  readonly terminalId: string;
  readonly branchId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

export interface Applied {
  readonly body: unknown;
  /** True when the document was already recorded (nothing written). */
  readonly replayed: boolean;
}

/** Order rules run unchanged; the context carries the terminal as actor so events and audit name the device. */
const ctxOf = (t: TerminalOrderContext): OrdersCtx => ({
  tenant: { tenantId: t.tenantId, requestId: t.requestId },
  userId: t.terminalId,
  requestId: t.requestId,
  now: t.now,
  ids: t.ids,
  actor: { type: "device", id: t.terminalId },
});

/** Unauthorized and unknown are the same answer (AGENTS.md rule 7). */
async function operatorMay(
  tx: TxHandle,
  deps: { readonly operators: OperatorPort },
  t: TerminalOrderContext,
  operatorId: string,
  permission: string,
): Promise<void> {
  if (!(await deps.operators.can(tx, t.tenantId, operatorId, permission))) notFound();
}

/** Another branch's document is not found, not forbidden. */
async function inBranch(
  tx: TxHandle,
  t: TerminalOrderContext,
  table: "orders.orders" | "orders.quotes",
  id: string,
): Promise<void> {
  const r = await tx.query<{ branch_id: string }>(
    `select branch_id from ${table} where tenant_id = $1 and id = $2`,
    [t.tenantId, id],
  );
  if (r.rows[0]?.branch_id !== t.branchId) notFound();
}

/** Audit rows name the device; events already carry it through the context. */
async function applied(tx: TxHandle, t: TerminalOrderContext, r: CommandResult): Promise<Applied> {
  await appendAudit(
    tx,
    r.audit.map((a) => ({
      ...a,
      actorType: "device",
      actorId: t.terminalId,
      deviceId: t.terminalId,
      requestId: t.requestId,
    })),
  );
  await appendOutbox(tx, r.events ?? []);
  return { body: r.body, replayed: false };
}

export async function advanceFromTerminal(
  tx: TxHandle,
  deps: OrdersDeps,
  t: TerminalOrderContext,
  cmd: AdvanceOrderCommand,
): Promise<Applied> {
  await operatorMay(tx, deps, t, cmd.operatorId, "orders:fulfil");
  await inBranch(tx, t, "orders.orders", cmd.orderId);
  return applied(tx, t, await advanceOrderCommand(tx, ctxOf(t), cmd.orderId, { to: cmd.to }, deps));
}

export async function completeFromTerminal(
  tx: TxHandle,
  deps: OrdersDeps,
  t: TerminalOrderContext,
  cmd: CompleteOrderCommand,
): Promise<Applied> {
  await operatorMay(tx, deps, t, cmd.operatorId, "orders:fulfil");
  await inBranch(tx, t, "orders.orders", cmd.orderId);
  return applied(
    tx,
    t,
    await completeOrderCommand(tx, ctxOf(t), cmd.orderId, { outcome: cmd.outcome }, deps),
  );
}

/**
 * Marks a quote converted by the sale that carried its lines. Re-applying the same sale is a replay (the first
 * answer again); a different sale, or a quote that is not sent or accepted and unexpired, is refused.
 */
export async function redeemQuoteFromTerminal(
  tx: TxHandle,
  deps: OrdersDeps,
  t: TerminalOrderContext,
  cmd: RedeemQuoteCommand,
): Promise<Applied> {
  await operatorMay(tx, deps, t, cmd.operatorId, "sales:sell");
  const row = await loadRow(tx, t.tenantId, cmd.quoteId, true);
  if (row.branch_id !== t.branchId) notFound();
  if (row.status === "converted") {
    if (row.converted_sale_id !== cmd.saleId) throw conflict("This quote was already converted.");
    return { body: await getQuote(tx, t.tenantId, cmd.quoteId, t.now), replayed: true };
  }
  const now = effective(row, today(t.now));
  if (now === "expired") throw conflict("This quote has expired.");
  if (now !== "sent" && now !== "accepted")
    throw conflict(`A quote that is ${now} cannot be redeemed.`);
  // The device chain applies complete_sale before redeem_quote, so the sale must already be here, at this branch.
  if ((await deps.sales.saleBranch(tx, t.tenantId, cmd.saleId)) !== t.branchId)
    throw conflict("The sale for this quote was not found.");
  await tx.query(
    `update orders.quotes set status = 'converted', converted_sale_id = $3, version = version + 1, updated_at = $4
      where tenant_id = $1 and id = $2`,
    [t.tenantId, cmd.quoteId, cmd.saleId, t.now],
  );
  const body = await getQuote(tx, t.tenantId, cmd.quoteId, t.now);
  return applied(tx, t, {
    body,
    audit: [
      {
        action: "orders.quote.redeemed",
        entity: "orders.quote",
        entityId: cmd.quoteId,
        before: { status: now },
        after: { status: "converted", saleId: cmd.saleId },
      },
    ],
    events: [
      ordersEvent(QuoteRedeemedV1, ctxOf(t), `quote/${cmd.quoteId}`, {
        quoteId: cmd.quoteId,
        quoteNo: Number(row.quote_no),
        saleId: cmd.saleId,
      }),
    ],
  });
}

const ACTIVE = ["confirmed", "picking", "packed", "ready"];
// Must match the predicate of orders_branch_queue_idx (migration 0004).
const ACTIVE_SQL = ACTIVE.map((s) => `'${s}'`).join(", ");
/** shortcut: the first 200 open orders of the branch, oldest first; keyset paging when a branch reaches that. */
const QUEUE_LIMIT = 200;

export interface TerminalLine {
  variantId: string;
  name: string;
  qty: string;
  unitPriceMinor: number;
  totalMinor: number;
}

/** Lines of many documents, names in one more query: two queries however many documents. */
async function namedLines(
  tx: TxHandle,
  tenantId: string,
  kind: "quote" | "order",
  ids: readonly string[],
  docs: OrdersDeps["docs"],
): Promise<Map<string, TerminalLine[]>> {
  const lines = await loadLines(tx, tenantId, kind, ids);
  const variants = [...new Set([...lines.values()].flat().map((l) => l.variantId))];
  const names = await docs.variantNames(tx, tenantId, variants);
  const out = new Map<string, TerminalLine[]>();
  for (const [id, ls] of lines)
    out.set(
      id,
      ls.map((l) => toTerminalLine(l, names)),
    );
  return out;
}

const toTerminalLine = (l: LineView, names: ReadonlyMap<string, string>): TerminalLine => ({
  variantId: l.variantId,
  name: names.get(l.variantId) ?? "",
  qty: l.qty,
  unitPriceMinor: l.unitPriceMinor,
  totalMinor: l.totalMinor,
});

/**
 * The branch's open orders for the till's fulfilment screen. Index: orders_branch_queue_idx (partial on ACTIVE); the
 * statuses are literals so the planner can match that partial index.
 */
export async function terminalQueue(
  tx: TxHandle,
  tenantId: string,
  branchId: string,
  docs: OrdersDeps["docs"],
) {
  const r = await tx.query<OrderRow>(
    `select ${COLS} from orders.orders where tenant_id = $1 and branch_id = $2 and status in (${ACTIVE_SQL})
       order by id limit ${String(QUEUE_LIMIT)}`,
    [tenantId, branchId],
  );
  const lines = await namedLines(
    tx,
    tenantId,
    "order",
    r.rows.map((o) => o.id),
    docs,
  );
  return {
    items: r.rows.map((o) => ({
      id: o.id,
      orderNo: Number(o.order_no),
      orderRef: orderRef(Number(o.order_no)),
      status: o.status,
      fulfilment: o.fulfilment,
      kind: o.kind,
      currency: o.currency,
      paidMinor: Number(o.paid_minor),
      totalMinor: Number(o.total_minor),
      lines: lines.get(o.id) ?? [],
    })),
  };
}

/** One sent or accepted, unexpired quote of the branch by its number, with frozen lines. Unknown is NOT_FOUND. */
export async function terminalQuoteByNo(
  tx: TxHandle,
  tenantId: string,
  branchId: string,
  no: number,
  now: Date,
  docs: OrdersDeps["docs"],
) {
  // Expiry in SQL mirrors effective(): valid_until before today is expired. Index: quotes_no_uq (tenant_id, quote_no).
  const r = await tx.query<QuoteRow>(
    `select ${QUOTE_COLS} from orders.quotes where tenant_id = $1 and quote_no = $2 and branch_id = $3
       and status in ('sent', 'accepted') and valid_until >= $4::date`,
    [tenantId, no, branchId, today(now)],
  );
  const q = r.rows[0] ?? notFound();
  const lines = await namedLines(tx, tenantId, "quote", [q.id], docs);
  return {
    id: q.id,
    quoteNo: Number(q.quote_no),
    quoteRef: quoteRef(Number(q.quote_no)),
    status: q.status,
    validUntil: q.valid_until,
    currency: q.currency,
    totalMinor: Number(q.total_minor),
    lines: lines.get(q.id) ?? [],
  };
}
