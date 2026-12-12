import { stale } from "@wise-biz/module-kit";

import { addDays } from "../domain/order.ts";
import { QuoteConvertedV1, QuoteCreatedV1 } from "../events.ts";

import { insertLines, loadLines, priceLines } from "./lines.ts";
import { enqueueMessage } from "./messages.ts";
import { createdEvent, insertOrder, loadOrderView } from "./orders.ts";
import { getSettings } from "./settings.ts";
import {
  conflict,
  decodeCursor,
  invalid,
  nextNo,
  notFound,
  one,
  ordersEvent,
  page,
  quoteRef,
  today,
} from "./shared.ts";

import type { LineView } from "./lines.ts";
import type { OrdersDeps } from "../port.ts";
import type {
  CreateQuoteSchema,
  PatchQuoteSchema,
  QuoteListQuery,
  ConvertQuoteSchema,
} from "../schemas.ts";
import type { TxHandle } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { z } from "zod";

type QuoteStatus = "draft" | "sent" | "accepted" | "expired" | "cancelled" | "converted";

interface QuoteRow {
  id: string;
  quote_no: string;
  status: QuoteStatus;
  branch_id: string;
  location_id: string;
  customer_id: string | null;
  price_list_id: string;
  currency: string;
  valid_until: string;
  notes: string;
  discount_minor: string;
  tax_minor: string;
  total_minor: string;
  converted_order_id: string | null;
  converted_sale_id: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}
export const COLS = `id, quote_no::text as quote_no, status, branch_id, location_id, customer_id, price_list_id, currency,
  valid_until::text as valid_until, notes, discount_minor::text as discount_minor, tax_minor::text as tax_minor,
  total_minor::text as total_minor, converted_order_id, converted_sale_id, version, created_at, updated_at`;

export type { QuoteRow };

export interface QuoteView {
  id: string;
  quoteNo: number;
  quoteRef: string;
  status: QuoteStatus;
  branchId: string;
  locationId: string;
  customerId: string | null;
  priceListId: string;
  currency: string;
  validUntil: string;
  notes: string;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
  convertedOrderId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  lines: LineView[];
}

/** Expiry is computed at read time; the sweep persists it later. */
export const effective = (r: QuoteRow, now: string): QuoteStatus =>
  (r.status === "draft" || r.status === "sent" || r.status === "accepted") && r.valid_until < now
    ? "expired"
    : r.status;

async function views(
  tx: TxHandle,
  tenantId: string,
  rows: readonly QuoteRow[],
  now: string,
): Promise<QuoteView[]> {
  const lines = await loadLines(
    tx,
    tenantId,
    "quote",
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({
    id: r.id,
    quoteNo: Number(r.quote_no),
    quoteRef: quoteRef(Number(r.quote_no)),
    status: effective(r, now),
    branchId: r.branch_id,
    locationId: r.location_id,
    customerId: r.customer_id,
    priceListId: r.price_list_id,
    currency: r.currency,
    validUntil: r.valid_until,
    notes: r.notes,
    discountMinor: Number(r.discount_minor),
    taxMinor: Number(r.tax_minor),
    totalMinor: Number(r.total_minor),
    convertedOrderId: r.converted_order_id,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    lines: lines.get(r.id) ?? [],
  }));
}

export async function loadRow(
  tx: TxHandle,
  tenantId: string,
  id: string,
  lock: boolean,
): Promise<QuoteRow> {
  const r = await tx.query<QuoteRow>(
    `select ${COLS} from orders.quotes where tenant_id = $1 and id = $2${lock ? " for update" : ""}`,
    [tenantId, id],
  );
  return r.rows[0] ?? notFound();
}

async function view(tx: TxHandle, tenantId: string, row: QuoteRow, now: Date): Promise<QuoteView> {
  return one(await views(tx, tenantId, [row], today(now)));
}

export async function getQuote(
  tx: TxHandle,
  tenantId: string,
  id: string,
  now: Date,
): Promise<QuoteView> {
  return view(tx, tenantId, await loadRow(tx, tenantId, id, false), now);
}

export async function listQuotes(
  tx: TxHandle,
  tenantId: string,
  q: z.infer<typeof QuoteListQuery>,
  now: Date,
) {
  const params: unknown[] = [tenantId];
  const where = ["tenant_id = $1"];
  if (q.status !== undefined) {
    params.push(q.status);
    where.push(`status = $${String(params.length)}`);
  }
  if (q.after !== undefined) {
    params.push(decodeCursor(q.after));
    where.push(`id < $${String(params.length)}`);
  }
  params.push(q.limit + 1);
  // Newest first. Indexes: primary key (unfiltered), quotes_status_idx.
  const r = await tx.query<QuoteRow>(
    `select ${COLS} from orders.quotes where ${where.join(" and ")} order by id desc limit $${String(params.length)}`,
    params,
  );
  const p = page(r.rows, q.limit);
  return { items: await views(tx, tenantId, p.items, today(now)), nextCursor: p.nextCursor };
}

const summary = (q: QuoteView) => ({
  quoteNo: q.quoteNo,
  status: q.status,
  totalMinor: q.totalMinor,
  validUntil: q.validUntil,
});

export async function createQuoteCommand(
  tx: TxHandle,
  ctx: CommandContext,
  b: z.infer<typeof CreateQuoteSchema>,
  deps: OrdersDeps,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  if (!(await deps.refs.branchExists(tx, tenantId, b.branchId)))
    invalid("branchId", "Unknown branch.");
  if (!(await deps.refs.locationExists(tx, tenantId, b.locationId)))
    invalid("locationId", "Unknown location.");
  const now = today(ctx.now);
  const validUntil = b.validUntil ?? addDays(now, (await getSettings(tx, tenantId)).quoteValidDays);
  if (validUntil < now) invalid("validUntil", "Cannot be in the past.");
  const priced = await priceLines(tx, tenantId, deps.pricing, b.priceListId, b.lines, ctx.now);
  const quoteNo = await nextNo(tx, tenantId, "quote");
  const id = ctx.ids.uuidv7();
  await tx.query(
    `insert into orders.quotes (tenant_id, id, quote_no, branch_id, location_id, customer_id, price_list_id, currency,
       status, valid_until, notes, discount_minor, tax_minor, total_minor, version, created_by, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, $11, $12, $13, 1, $14, $15, $15)`,
    [
      tenantId,
      id,
      quoteNo,
      b.branchId,
      b.locationId,
      b.customerId,
      b.priceListId,
      priced.currency,
      validUntil,
      b.notes,
      priced.discountMinor,
      priced.taxMinor,
      priced.totalMinor,
      ctx.userId,
      ctx.now,
    ],
  );
  await insertLines(tx, tenantId, "quote", id, priced.lines);
  const after = await getQuote(tx, tenantId, id, ctx.now);
  return {
    status: 201,
    body: after,
    audit: [
      {
        action: "orders.quote.created",
        entity: "orders.quote",
        entityId: id,
        after: summary(after),
      },
    ],
    events: [
      ordersEvent(QuoteCreatedV1, ctx, `quote/${id}`, {
        quoteId: id,
        quoteNo,
        customerId: b.customerId,
        currency: priced.currency,
        totalMinor: priced.totalMinor,
        validUntil,
      }),
    ],
  };
}

export async function patchQuoteCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  ifMatch: number,
  b: z.infer<typeof PatchQuoteSchema>,
  deps: OrdersDeps,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const row = await loadRow(tx, tenantId, id, true);
  if (row.version !== ifMatch) throw stale();
  if (effective(row, today(ctx.now)) !== "draft")
    throw conflict("Only a draft quote can be edited.");
  const validUntil = b.validUntil ?? row.valid_until;
  if (validUntil < today(ctx.now)) invalid("validUntil", "Cannot be in the past.");
  let totals = {
    discount: row.discount_minor,
    tax: row.tax_minor,
    total: row.total_minor,
  };
  if (b.lines !== undefined) {
    // Prices are re-frozen at every line edit.
    const priced = await priceLines(
      tx,
      tenantId,
      deps.pricing,
      row.price_list_id,
      b.lines,
      ctx.now,
    );
    await tx.query("delete from orders.quote_lines where tenant_id = $1 and quote_id = $2", [
      tenantId,
      id,
    ]);
    await insertLines(tx, tenantId, "quote", id, priced.lines);
    totals = {
      discount: String(priced.discountMinor),
      tax: String(priced.taxMinor),
      total: String(priced.totalMinor),
    };
  }
  await tx.query(
    `update orders.quotes set notes = $3, valid_until = $4, discount_minor = $5, tax_minor = $6, total_minor = $7,
       version = version + 1, updated_at = $8 where tenant_id = $1 and id = $2`,
    [
      tenantId,
      id,
      b.notes ?? row.notes,
      validUntil,
      totals.discount,
      totals.tax,
      totals.total,
      ctx.now,
    ],
  );
  const after = await getQuote(tx, tenantId, id, ctx.now);
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: "orders.quote.updated",
        entity: "orders.quote",
        entityId: id,
        before: { totalMinor: Number(row.total_minor), version: row.version },
        after: summary(after),
      },
    ],
    noEvents: true,
  };
}

const MOVES = {
  send: { from: ["draft"], to: "sent" },
  accept: { from: ["sent"], to: "accepted" },
  cancel: { from: ["draft", "sent", "accepted"], to: "cancelled" },
} as const;

export async function moveQuoteCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  move: keyof typeof MOVES,
  deps: Pick<OrdersDeps, "docs">,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const row = await loadRow(tx, tenantId, id, true);
  const now = effective(row, today(ctx.now));
  const m = MOVES[move];
  if (!(m.from as readonly QuoteStatus[]).includes(now))
    throw conflict(
      `A quote that is ${now} cannot be ${m.to === "cancelled" ? "cancelled" : m.to}.`,
    );
  await tx.query(
    `update orders.quotes set status = $3, version = version + 1, updated_at = $4 where tenant_id = $1 and id = $2`,
    [tenantId, id, m.to, ctx.now],
  );
  if (m.to === "sent")
    await enqueueMessage(tx, ctx, deps.docs, {
      kind: "quote_sent",
      quoteId: id,
      customerId: row.customer_id,
      branchId: row.branch_id,
      no: Number(row.quote_no),
      currency: row.currency,
      totalMinor: Number(row.total_minor),
      validUntil: row.valid_until,
    });
  const after = await getQuote(tx, tenantId, id, ctx.now);
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: `orders.quote.${m.to}`,
        entity: "orders.quote",
        entityId: id,
        before: { status: now },
        after: { status: m.to },
      },
    ],
    noEvents: true,
  };
}

export async function convertQuoteCommand(
  tx: TxHandle,
  ctx: CommandContext,
  id: string,
  b: z.infer<typeof ConvertQuoteSchema>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const row = await loadRow(tx, tenantId, id, true);
  if (row.status === "converted") throw conflict("This quote was already converted.");
  const now = effective(row, today(ctx.now));
  if (now === "expired") throw conflict("This quote has expired.");
  if (now !== "sent" && now !== "accepted")
    throw conflict(`A quote that is ${now} cannot be converted.`);
  const lines = (await loadLines(tx, tenantId, "quote", [id])).get(id) ?? [];
  // The order copies the frozen prices: no re-pricing, so they hold until the quote expires.
  const o = {
    channel: b.channel,
    kind: "standard" as const,
    fulfilment: b.fulfilment,
    status: "pending" as const,
    branchId: row.branch_id,
    locationId: row.location_id,
    customerId: row.customer_id,
    deliveryAddressId: b.deliveryAddressId,
    quoteId: id,
    priceListId: row.price_list_id,
    currency: row.currency,
    discountMinor: Number(row.discount_minor),
    taxMinor: Number(row.tax_minor),
    totalMinor: Number(row.total_minor),
    notes: row.notes,
    lines,
  };
  const { id: orderId, orderNo } = await insertOrder(tx, ctx, o);
  await tx.query(
    `update orders.quotes set status = 'converted', converted_order_id = $3, version = version + 1, updated_at = $4
      where tenant_id = $1 and id = $2`,
    [tenantId, id, orderId, ctx.now],
  );
  return {
    status: 201,
    body: await loadOrderView(tx, tenantId, orderId),
    audit: [
      {
        action: "orders.quote.converted",
        entity: "orders.quote",
        entityId: id,
        before: { status: now },
        after: { status: "converted", orderId, orderNo },
      },
    ],
    events: [
      ordersEvent(QuoteConvertedV1, ctx, `quote/${id}`, {
        quoteId: id,
        quoteNo: Number(row.quote_no),
        orderId,
        orderNo,
      }),
      createdEvent(ctx, orderId, orderNo, o),
    ],
  };
}
