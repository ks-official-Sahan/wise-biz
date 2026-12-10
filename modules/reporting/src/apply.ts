import { z } from "zod";

/** The one method both a consumer's PoolClient and the API's tenant transaction offer. */
export interface Q {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

const int = z.number().int();
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const decimal = z.string().regex(/^-?\d{1,14}(\.\d{1,4})?$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const tender = z.object({ kind: z.string().min(1).max(40), amountMinor: int });

/**
 * Tolerant readers of the sales events (consumer-driven: no import of the sales module). Only the fields reporting
 * needs; anything else the producer sends is ignored, so sales can add fields without breaking this module.
 */
export const ShiftOpened = z.object({
  tenantId: uuid,
  data: z.object({
    shiftId: uuid,
    branchId: uuid,
    terminalId: uuid,
    businessDate: date,
    currency,
  }),
});
export const SaleCompleted = z.object({
  tenantId: uuid,
  data: z.object({
    saleId: uuid,
    branchId: uuid,
    terminalId: uuid,
    operatorId: uuid.optional(),
    completedAt: z.string().optional(),
    businessDate: date,
    currency,
    subtotalMinor: int,
    discountMinor: int,
    feeMinor: int,
    taxMinor: int,
    payableMinor: int,
    lines: z.array(
      z.object({
        variantId: uuid,
        sku: z.string(),
        qty: decimal,
        discountMinor: int,
        taxMinor: int,
        totalMinor: int,
        unitCostMinor: int.nullable(),
      }),
    ),
    tenders: z.array(tender),
    /** Tax by rule; events from before it was added carry none. */
    taxes: z
      .array(
        z.object({
          ruleId: z.string().min(1).max(64),
          name: z.string().max(60),
          rateBps: int,
          baseMinor: int,
          amountMinor: int,
        }),
      )
      .default([]),
  }),
});
export const SaleVoided = z.object({
  tenantId: uuid,
  data: z.object({ saleId: uuid }),
});
export const ReturnCompleted = z.object({
  tenantId: uuid,
  data: z.object({
    returnId: uuid,
    shiftId: uuid,
    businessDate: date,
    currency,
    totalMinor: int,
    lines: z.array(z.object({ variantId: uuid, sku: z.string(), qty: decimal, refundMinor: int })),
    tenders: z.array(tender),
  }),
});

interface Line {
  variantId: string;
  sku: string;
  qty: string;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
  unitCostMinor: number | null;
}
interface Tender {
  kind: string;
  amountMinor: number;
}
interface TaxByRule {
  ruleId: string;
  name: string;
  rateBps: number;
  baseMinor: number;
  amountMinor: number;
}
export interface SaleFact {
  tenantId: string;
  saleId: string;
  branchId: string;
  terminalId: string;
  /** The nil UUID when the event predates operators. */
  operatorId?: string | undefined;
  /** Hour 0-23 of the branch's local day; undefined when the zone or time is unknown. */
  localHour?: number | undefined;
  businessDate: string;
  currency: string;
  subtotalMinor: number;
  discountMinor: number;
  feeMinor: number;
  taxMinor: number;
  payableMinor: number;
  lines: Line[];
  tenders: Tender[];
  taxes: TaxByRule[];
}
export interface ReturnFact {
  tenantId: string;
  returnId: string;
  branchId: string;
  terminalId: string;
  businessDate: string;
  currency: string;
  totalMinor: number;
  lines: { variantId: string; sku: string; qty: string; refundMinor: number }[];
  tenders: Tender[];
}

/**
 * A rebuild deletes a range and re-reads the facts; a consumer adding a fact in between would be counted twice. Events
 * take the tenant's reporting lock shared (they never block each other), a rebuild takes it exclusive.
 */
/**
 * Serializes the sale and the void of ONE sale. Both run under the shared tenant lock, so without this a void could
 * commit its "not projected yet" note while the sale's transaction, which cannot see it, commits without applying it.
 */
async function lockSale(q: Q, tenantId: string, saleId: string): Promise<void> {
  await q.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `reporting:sale:${tenantId}:${saleId}`,
  ]);
}

async function lock(q: Q, tenantId: string, exclusive: boolean): Promise<void> {
  await q.query(
    exclusive
      ? "select pg_advisory_xact_lock(hashtextextended($1, 0))"
      : "select pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
    [`reporting:${tenantId}`],
  );
}

/** Quantities have up to 4 decimals: sum them as integers in 1/10000, so no float drift reaches a rollup. */
/** The hour (0-23) of an instant in a time zone, or undefined when either is unusable. */
export function localHour(
  iso: string | undefined,
  zone: string | null | undefined,
): number | undefined {
  if (iso === undefined || zone === null || zone === undefined) return undefined;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return undefined;
  try {
    const h = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date(t));
    return Number(h) % 24;
  } catch {
    return undefined; // an unknown zone name
  }
}

const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const SCALE = 10_000;
const scaled = (qty: string): number => Math.round(Number(qty) * SCALE);
const unscaled = (n: number): string => (n / SCALE).toFixed(4);

interface SkuAgg {
  variantId: string;
  sku: string;
  qty: number;
  revenue: number;
  discount: number;
  tax: number;
  cost: number;
}
function bySku(lines: readonly Line[], sign: 1 | -1): SkuAgg[] {
  const m = new Map<string, SkuAgg>();
  for (const l of lines) {
    const a = m.get(l.variantId) ?? {
      variantId: l.variantId,
      sku: l.sku,
      qty: 0,
      revenue: 0,
      discount: 0,
      tax: 0,
      cost: 0,
    };
    const q = scaled(l.qty);
    a.qty += sign * q;
    a.revenue += sign * l.totalMinor;
    a.discount += sign * l.discountMinor;
    a.tax += sign * l.taxMinor;
    // Cost of the line: unit cost times quantity, rounded once per line (the same rule the sale uses for margin).
    a.cost += sign * (l.unitCostMinor === null ? 0 : Math.round((l.unitCostMinor * q) / SCALE));
    m.set(l.variantId, a);
  }
  // Rows are locked in this order by the upsert: sorting keeps two sales that share products from deadlocking.
  return [...m.values()].sort((a, b) => a.variantId.localeCompare(b.variantId));
}
function byKind(
  tenders: readonly Tender[],
  sign: 1 | -1,
): { kind: string; count: number; minor: number }[] {
  const m = new Map<string, { kind: string; count: number; minor: number }>();
  for (const t of tenders) {
    const a = m.get(t.kind) ?? { kind: t.kind, count: 0, minor: 0 };
    a.count += sign;
    a.minor += sign * t.amountMinor;
    m.set(t.kind, a);
  }
  return [...m.values()].sort((a, b) => a.kind.localeCompare(b.kind));
}

/** Adds (+1) or removes (-1) one completed sale from every rollup. A void is the removal plus a void count. */
async function applySale(q: Q, f: SaleFact, sign: 1 | -1): Promise<void> {
  const voided = sign === -1;
  await q.query(
    `insert into reporting.rollup_day
       (tenant_id, business_date, branch_id, terminal_id, currency, sales_count, subtotal_minor, discount_minor,
        fee_minor, tax_minor, payable_minor, voids_count, voids_payable_minor)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     on conflict (tenant_id, business_date, branch_id, terminal_id, currency) do update set
       sales_count = reporting.rollup_day.sales_count + excluded.sales_count,
       subtotal_minor = reporting.rollup_day.subtotal_minor + excluded.subtotal_minor,
       discount_minor = reporting.rollup_day.discount_minor + excluded.discount_minor,
       fee_minor = reporting.rollup_day.fee_minor + excluded.fee_minor,
       tax_minor = reporting.rollup_day.tax_minor + excluded.tax_minor,
       payable_minor = reporting.rollup_day.payable_minor + excluded.payable_minor,
       voids_count = reporting.rollup_day.voids_count + excluded.voids_count,
       voids_payable_minor = reporting.rollup_day.voids_payable_minor + excluded.voids_payable_minor`,
    [
      f.tenantId,
      f.businessDate,
      f.branchId,
      f.terminalId,
      f.currency,
      sign,
      sign * f.subtotalMinor,
      sign * f.discountMinor,
      sign * f.feeMinor,
      sign * f.taxMinor,
      sign * f.payableMinor,
      voided ? 1 : 0,
      voided ? f.payableMinor : 0,
    ],
  );
  const skus = bySku(f.lines, sign).map((a) => ({
    variant_id: a.variantId,
    sku: a.sku,
    qty: unscaled(a.qty),
    revenue: a.revenue,
    discount: a.discount,
    tax: a.tax,
    cost: a.cost,
  }));
  if (skus.length > 0)
    await q.query(
      `insert into reporting.rollup_sku_day
         (tenant_id, business_date, branch_id, variant_id, sku, currency, qty, revenue_minor, discount_minor,
          tax_minor, cost_minor)
       select $1, $2, $3, r.variant_id, r.sku, $4, r.qty, r.revenue, r.discount, r.tax, r.cost
         from jsonb_to_recordset($5::jsonb) as r(variant_id uuid, sku text, qty numeric, revenue bigint,
                                                   discount bigint, tax bigint, cost bigint)
       on conflict (tenant_id, business_date, branch_id, variant_id, currency) do update set
         qty = reporting.rollup_sku_day.qty + excluded.qty,
         revenue_minor = reporting.rollup_sku_day.revenue_minor + excluded.revenue_minor,
         discount_minor = reporting.rollup_sku_day.discount_minor + excluded.discount_minor,
         tax_minor = reporting.rollup_sku_day.tax_minor + excluded.tax_minor,
         cost_minor = reporting.rollup_sku_day.cost_minor + excluded.cost_minor`,
      [f.tenantId, f.businessDate, f.branchId, f.currency, JSON.stringify(skus)],
    );
  await q.query(
    `insert into reporting.rollup_operator_day
       (tenant_id, business_date, branch_id, operator_id, currency, sales_count, discount_minor, payable_minor,
        voids_count, voids_payable_minor)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (tenant_id, business_date, branch_id, operator_id, currency) do update set
       sales_count = reporting.rollup_operator_day.sales_count + excluded.sales_count,
       discount_minor = reporting.rollup_operator_day.discount_minor + excluded.discount_minor,
       payable_minor = reporting.rollup_operator_day.payable_minor + excluded.payable_minor,
       voids_count = reporting.rollup_operator_day.voids_count + excluded.voids_count,
       voids_payable_minor = reporting.rollup_operator_day.voids_payable_minor + excluded.voids_payable_minor`,
    [
      f.tenantId,
      f.businessDate,
      f.branchId,
      f.operatorId ?? NIL_UUID,
      f.currency,
      sign,
      sign * f.discountMinor,
      sign * f.payableMinor,
      voided ? 1 : 0,
      voided ? f.payableMinor : 0,
    ],
  );
  if (f.localHour !== undefined) {
    await q.query(
      `insert into reporting.rollup_hour (tenant_id, business_date, branch_id, hour, currency, sales_count, payable_minor)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (tenant_id, business_date, branch_id, hour, currency) do update set
         sales_count = reporting.rollup_hour.sales_count + excluded.sales_count,
         payable_minor = reporting.rollup_hour.payable_minor + excluded.payable_minor`,
      [
        f.tenantId,
        f.businessDate,
        f.branchId,
        f.localHour,
        f.currency,
        sign,
        sign * f.payableMinor,
      ],
    );
  }
  const kinds = byKind(f.tenders, sign);
  if (kinds.length > 0)
    await q.query(
      `insert into reporting.rollup_tender_day
         (tenant_id, business_date, branch_id, kind, currency, tx_count, sales_minor)
       select $1, $2, $3, r.kind, $4, r.count, r.minor
         from jsonb_to_recordset($5::jsonb) as r(kind text, count int, minor bigint)
       on conflict (tenant_id, business_date, branch_id, kind, currency) do update set
         tx_count = reporting.rollup_tender_day.tx_count + excluded.tx_count,
         sales_minor = reporting.rollup_tender_day.sales_minor + excluded.sales_minor`,
      [f.tenantId, f.businessDate, f.branchId, f.currency, JSON.stringify(kinds)],
    );
  // Sorted by key, like the others, so two transactions never lock the same rows in opposite order.
  // One row per (rule, rate): an upsert cannot touch the same row twice in one statement.
  const merged = new Map<
    string,
    { rule_id: string; rate_bps: number; name: string; base: number; tax: number }
  >();
  for (const t of f.taxes) {
    const k = `${t.ruleId}\u0000${String(t.rateBps)}`;
    const m = merged.get(k) ?? {
      rule_id: t.ruleId,
      rate_bps: t.rateBps,
      name: t.name,
      base: 0,
      tax: 0,
    };
    m.base += sign * t.baseMinor;
    m.tax += sign * t.amountMinor;
    merged.set(k, m);
  }
  const taxes = [...merged.values()].sort((a, b) =>
    a.rule_id === b.rule_id ? a.rate_bps - b.rate_bps : a.rule_id < b.rule_id ? -1 : 1,
  );
  if (taxes.length > 0)
    await q.query(
      `insert into reporting.rollup_tax_day
         (tenant_id, business_date, branch_id, currency, rule_id, rate_bps, name, base_minor, tax_minor, sales_count)
       select $1, $2, $3, $4, r.rule_id, r.rate_bps, r.name, r.base, r.tax, $6
         from jsonb_to_recordset($5::jsonb) as r(rule_id text, rate_bps int, name text, base bigint, tax bigint)
       on conflict (tenant_id, business_date, branch_id, currency, rule_id, rate_bps) do update set
         name = excluded.name,
         base_minor = reporting.rollup_tax_day.base_minor + excluded.base_minor,
         tax_minor = reporting.rollup_tax_day.tax_minor + excluded.tax_minor,
         sales_count = reporting.rollup_tax_day.sales_count + excluded.sales_count`,
      [f.tenantId, f.businessDate, f.branchId, f.currency, JSON.stringify(taxes), sign],
    );
}

async function applyReturn(q: Q, f: ReturnFact): Promise<void> {
  await q.query(
    `insert into reporting.rollup_day
       (tenant_id, business_date, branch_id, terminal_id, currency, returns_count, returns_minor)
     values ($1, $2, $3, $4, $5, 1, $6)
     on conflict (tenant_id, business_date, branch_id, terminal_id, currency) do update set
       returns_count = reporting.rollup_day.returns_count + 1,
       returns_minor = reporting.rollup_day.returns_minor + excluded.returns_minor`,
    [f.tenantId, f.businessDate, f.branchId, f.terminalId, f.currency, f.totalMinor],
  );
  const m = new Map<string, { variant_id: string; sku: string; qty: number; refund: number }>();
  for (const l of f.lines) {
    const a = m.get(l.variantId) ?? { variant_id: l.variantId, sku: l.sku, qty: 0, refund: 0 };
    a.qty += scaled(l.qty);
    a.refund += l.refundMinor;
    m.set(l.variantId, a);
  }
  const skus = [...m.values()]
    .sort((a, b) => a.variant_id.localeCompare(b.variant_id))
    .map((a) => ({ ...a, qty: unscaled(a.qty) }));
  if (skus.length > 0)
    await q.query(
      `insert into reporting.rollup_sku_day
         (tenant_id, business_date, branch_id, variant_id, sku, currency, returned_qty, refund_minor)
       select $1, $2, $3, r.variant_id, r.sku, $4, r.qty, r.refund
         from jsonb_to_recordset($5::jsonb) as r(variant_id uuid, sku text, qty numeric, refund bigint)
       on conflict (tenant_id, business_date, branch_id, variant_id, currency) do update set
         returned_qty = reporting.rollup_sku_day.returned_qty + excluded.returned_qty,
         refund_minor = reporting.rollup_sku_day.refund_minor + excluded.refund_minor`,
      [f.tenantId, f.businessDate, f.branchId, f.currency, JSON.stringify(skus)],
    );
  const kinds = byKind(f.tenders, 1).map((k) => ({ kind: k.kind, minor: k.minor }));
  if (kinds.length > 0)
    await q.query(
      `insert into reporting.rollup_tender_day (tenant_id, business_date, branch_id, kind, currency, refunds_minor)
       select $1, $2, $3, r.kind, $4, r.minor
         from jsonb_to_recordset($5::jsonb) as r(kind text, minor bigint)
       on conflict (tenant_id, business_date, branch_id, kind, currency) do update set
         refunds_minor = reporting.rollup_tender_day.refunds_minor + excluded.refunds_minor`,
      [f.tenantId, f.businessDate, f.branchId, f.currency, JSON.stringify(kinds)],
    );
}

// ---- event handlers (each runs in the consumer's transaction; redelivery changes nothing) ----

export async function onShiftOpened(q: Q, payload: unknown): Promise<void> {
  const e = ShiftOpened.parse(payload);
  await lock(q, e.tenantId, false);
  await q.query(
    `insert into reporting.shift_facts (tenant_id, shift_id, branch_id, terminal_id, business_date, currency)
     values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
    [
      e.tenantId,
      e.data.shiftId,
      e.data.branchId,
      e.data.terminalId,
      e.data.businessDate,
      e.data.currency,
    ],
  );
}

/** Returns true when the sale was new (the rollups moved). */
export async function onSaleCompleted(
  q: Q,
  payload: unknown,
  zone?: string | null,
): Promise<boolean> {
  const e = SaleCompleted.parse(payload);
  await lock(q, e.tenantId, false);
  const d = e.data;
  await lockSale(q, e.tenantId, d.saleId);
  const hour = localHour(d.completedAt, zone);
  const r = await q.query(
    `insert into reporting.sale_facts
       (tenant_id, sale_id, branch_id, terminal_id, business_date, currency, subtotal_minor, discount_minor,
        fee_minor, tax_minor, payable_minor, lines, tenders, operator_id, completed_at, local_hour, taxes)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17::jsonb)
     on conflict do nothing`,
    [
      e.tenantId,
      d.saleId,
      d.branchId,
      d.terminalId,
      d.businessDate,
      d.currency,
      d.subtotalMinor,
      d.discountMinor,
      d.feeMinor,
      d.taxMinor,
      d.payableMinor,
      JSON.stringify(d.lines),
      JSON.stringify(d.tenders),
      d.operatorId ?? null,
      d.completedAt ?? null,
      hour ?? null,
      JSON.stringify(d.taxes),
    ],
  );
  if (r.rowCount !== 1) return false;
  await applySale(q, { tenantId: e.tenantId, ...d, localHour: hour }, 1);
  // A void that arrived first was parked: apply it now, so the order of the two events never changes the result.
  const parked = await q.query(
    "delete from reporting.pending_voids where tenant_id = $1 and sale_id = $2 returning sale_id",
    [e.tenantId, d.saleId],
  );
  if (parked.rowCount === 1) await voidSale(q, e.tenantId, d.saleId);
  return true;
}

/** Marks a projected sale voided and takes it out of the rollups. False when it was not completed (already voided). */
async function voidSale(q: Q, tenantId: string, saleId: string): Promise<boolean> {
  const r = await q.query(
    `update reporting.sale_facts set status = 'voided'
      where tenant_id = $1 and sale_id = $2 and status = 'completed'
      returning sale_id`,
    [tenantId, saleId],
  );
  if (r.rowCount !== 1) return false;
  const f = await loadSale(q, tenantId, saleId);
  await applySale(q, f, -1);
  return true;
}

/**
 * Returns true when the void moved the rollups. A void for a sale not seen yet is parked in `pending_voids` and applied
 * when the sale lands (`onSaleCompleted`); it returns false and never throws for that.
 */
export async function onSaleVoided(q: Q, payload: unknown): Promise<boolean> {
  const e = SaleVoided.parse(payload);
  await lock(q, e.tenantId, false);
  await lockSale(q, e.tenantId, e.data.saleId);
  if (await voidSale(q, e.tenantId, e.data.saleId)) return true;
  const seen = await q.query(
    "select 1 from reporting.sale_facts where tenant_id = $1 and sale_id = $2",
    [e.tenantId, e.data.saleId],
  );
  if (seen.rowCount === 1) return false; // already voided: a redelivery
  await q.query(
    "insert into reporting.pending_voids (tenant_id, sale_id) values ($1, $2) on conflict do nothing",
    [e.tenantId, e.data.saleId],
  );
  return false;
}

export async function onReturnCompleted(q: Q, payload: unknown): Promise<boolean> {
  const e = ReturnCompleted.parse(payload);
  await lock(q, e.tenantId, false);
  const d = e.data;
  const shift = await q.query(
    "select branch_id, terminal_id from reporting.shift_facts where tenant_id = $1 and shift_id = $2",
    [e.tenantId, d.shiftId],
  );
  const s = shift.rows[0];
  if (s === undefined) throw new Error("shift not projected yet: retry the return");
  const f: ReturnFact = {
    tenantId: e.tenantId,
    returnId: d.returnId,
    branchId: String(s.branch_id),
    terminalId: String(s.terminal_id),
    businessDate: d.businessDate,
    currency: d.currency,
    totalMinor: d.totalMinor,
    lines: d.lines,
    tenders: d.tenders,
  };
  const r = await q.query(
    `insert into reporting.return_facts
       (tenant_id, return_id, branch_id, terminal_id, business_date, currency, total_minor, lines, tenders)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb) on conflict do nothing`,
    [
      f.tenantId,
      f.returnId,
      f.branchId,
      f.terminalId,
      f.businessDate,
      f.currency,
      f.totalMinor,
      JSON.stringify(f.lines),
      JSON.stringify(f.tenders),
    ],
  );
  if (r.rowCount !== 1) return false;
  await applyReturn(q, f);
  return true;
}

async function loadSale(q: Q, tenantId: string, saleId: string): Promise<SaleFact> {
  const r = await q.query(
    `select branch_id, terminal_id, business_date::text as business_date, currency, subtotal_minor, discount_minor,
            fee_minor, tax_minor, payable_minor, lines, tenders, operator_id, local_hour, taxes
       from reporting.sale_facts where tenant_id = $1 and sale_id = $2`,
    [tenantId, saleId],
  );
  return toSale(tenantId, saleId, r.rows[0] ?? {});
}
const toSale = (tenantId: string, saleId: string, r: Record<string, unknown>): SaleFact => ({
  tenantId,
  saleId,
  branchId: String(r.branch_id),
  terminalId: String(r.terminal_id),
  operatorId: typeof r.operator_id === "string" ? r.operator_id : undefined,
  localHour: typeof r.local_hour === "number" ? r.local_hour : undefined,
  businessDate: String(r.business_date),
  currency: String(r.currency),
  subtotalMinor: Number(r.subtotal_minor),
  discountMinor: Number(r.discount_minor),
  feeMinor: Number(r.fee_minor),
  taxMinor: Number(r.tax_minor),
  payableMinor: Number(r.payable_minor),
  lines: r.lines as Line[],
  tenders: r.tenders as Tender[],
  taxes: r.taxes as TaxByRule[],
});

/**
 * Recompute the rollups of a date range from the facts: delete the range, then apply every fact again with the same
 * code the consumer uses, so a rebuild can never disagree with the incremental result. A voided sale is its addition
 * and removal, which leaves only its void count. Safe to repeat.
 */
export async function rebuild(
  q: Q,
  tenantId: string,
  from: string,
  to: string,
): Promise<{ sales: number; returns: number }> {
  await lock(q, tenantId, true);
  for (const table of [
    "rollup_day",
    "rollup_sku_day",
    "rollup_tender_day",
    "rollup_operator_day",
    "rollup_hour",
    "rollup_tax_day",
  ]) {
    await q.query(
      `delete from reporting.${table} where tenant_id = $1 and business_date between $2 and $3`,
      [tenantId, from, to],
    );
  }
  const sales = await q.query(
    `select sale_id, status, branch_id, terminal_id, business_date::text as business_date, currency, subtotal_minor,
            discount_minor, fee_minor, tax_minor, payable_minor, lines, tenders, operator_id, local_hour, taxes
       from reporting.sale_facts
      where tenant_id = $1 and business_date between $2 and $3 order by business_date, sale_id`,
    [tenantId, from, to],
  );
  for (const r of sales.rows) {
    const f = toSale(tenantId, String(r.sale_id), r);
    await applySale(q, f, 1);
    if (r.status === "voided") await applySale(q, f, -1);
  }
  const returns = await q.query(
    `select return_id, branch_id, terminal_id, business_date::text as business_date, currency, total_minor, lines,
            tenders
       from reporting.return_facts
      where tenant_id = $1 and business_date between $2 and $3 order by business_date, return_id`,
    [tenantId, from, to],
  );
  for (const r of returns.rows) {
    await applyReturn(q, {
      tenantId,
      returnId: String(r.return_id),
      branchId: String(r.branch_id),
      terminalId: String(r.terminal_id),
      businessDate: String(r.business_date),
      currency: String(r.currency),
      totalMinor: Number(r.total_minor),
      lines: r.lines as ReturnFact["lines"],
      tenders: r.tenders as Tender[],
    });
  }
  return { sales: sales.rows.length, returns: returns.rows.length };
}
