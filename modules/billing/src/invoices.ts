import {
  BILLING_TOPIC,
  EntitlementsChangedV1,
  InvoiceIssuedV1,
  InvoicePaidV1,
  IssueInvoiceBody,
  MarkPaidBody,
  SubscriptionStatusChangedV1,
  invoiceLabel,
} from "@wise-biz/contracts";
import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { authorize, requireTenant, runCommand } from "@wise-biz/module-kit";
import { add, money, multiply, taxFromExclusive } from "@wise-biz/money";
import { WebhookSignatureError } from "@wise-biz/payments-adapters/gateway";
import { z } from "zod";

import { readSettings } from "./lifecycle.ts";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type { AuditDraft, AppEnv, CommandContext, ModuleDeps } from "@wise-biz/module-kit";
import type { GatewayAdapter } from "@wise-biz/payments-adapters/gateway";
import type { Context, MiddlewareHandler } from "hono";

/** wise-biz's own merchant gateway (ADR 0039): built by apps/api from secret params. Absent: no pay link, bank transfer only. */
export interface InvoiceGateway {
  readonly adapter: GatewayAdapter;
  readonly returnUrl?: string | undefined;
}

const SYSTEM_ACTOR = "00000000-0000-7000-8000-000000000001";
const DEFAULT_VAT_BPS = 1800;
const MAX_LIMIT = 100;

interface InvoiceRow {
  id: string;
  number: string;
  status: "open" | "paid";
  currency: string;
  subtotal_minor: string;
  vat_rate_bps: number;
  vat_minor: string;
  total_minor: string;
  issued_at: Date;
  due_at: Date;
  period_start: Date;
  period_end: Date;
  paid_at: Date | null;
  paid_via: "pay_link" | "bank_transfer" | null;
}
const COLS = `id, number, status, currency, subtotal_minor, vat_rate_bps, vat_minor, total_minor, issued_at,
  due_at, period_start, period_end, paid_at, paid_via`;

const view = (r: InvoiceRow) => ({
  id: r.id,
  number: Number(r.number),
  label: invoiceLabel(Number(r.number)),
  status: r.status,
  currency: r.currency,
  subtotalMinor: Number(r.subtotal_minor),
  vatRateBps: r.vat_rate_bps,
  vatMinor: Number(r.vat_minor),
  totalMinor: Number(r.total_minor),
  issuedAt: r.issued_at.toISOString(),
  dueAt: r.due_at.toISOString(),
  periodStart: r.period_start.toISOString(),
  periodEnd: r.period_end.toISOString(),
  paidAt: r.paid_at === null ? null : r.paid_at.toISOString(),
  paidVia: r.paid_via,
});

/** VAT on an exclusive subtotal; the only rounding is `@wise-biz/money`'s (half-even). */
export function priceInvoice(subtotalMinor: number, currency: string, vatBps: number) {
  const net = money(subtotalMinor, currency);
  const vat = taxFromExclusive(net, vatBps);
  return { subtotalMinor: net.minor, vatMinor: vat.minor, totalMinor: add(net, vat).minor };
}

type Ids = ModuleDeps["ids"];
interface Env {
  tenantId: string;
  now: Date;
  ids: Ids;
  requestId: string;
  actor: { type: "user" | "system"; id: string };
}

/** Outbox row carrying the full event envelope as payload (the lifecycle job's shape). */
function outbox(
  def: { type: string; version: number; parse: (v: unknown) => unknown },
  e: Env,
  data: object,
): OutboxEvent {
  const id = e.ids.uuidv7();
  const env = def.parse({
    id,
    type: def.type,
    version: def.version,
    source: "modules/billing",
    tenantId: e.tenantId,
    time: e.now.toISOString(),
    correlationId: e.requestId,
    actor: e.actor,
    subject: e.tenantId,
    data,
  });
  return {
    id,
    topic: BILLING_TOPIC,
    key: e.tenantId,
    type: def.type,
    version: def.version,
    payload: env,
  };
}

/** Issue one plan-price invoice (inside the caller's tenant tx). */
export async function issueInvoice(
  tx: TxHandle,
  e: Env,
  currency: string,
  reason: string,
): Promise<{ body: ReturnType<typeof view>; audit: AuditDraft[]; events: OutboxEvent[] }> {
  const s = await tx.query<{ status: string; plan_code: string; amount: string | null }>(
    // Index: subscriptions_tenant_uq; plan_prices pkey (plan_id, currency).
    `select s.status, p.code as plan_code, pp.amount_minor as amount
       from billing.subscriptions s join billing.plans p on p.id = s.plan_id
       left join billing.plan_prices pp on pp.plan_id = p.id and pp.currency = $2
      where s.tenant_id = $1 for update of s`,
    [e.tenantId, currency],
  );
  const sub = s.rows[0];
  if (sub === undefined) throw new DomainError("NOT_FOUND", "Tenant has no subscription");
  if (sub.status === "canceled") throw new DomainError("CONFLICT", "Subscription is canceled");
  if (sub.amount === null || Number(sub.amount) <= 0)
    throw new DomainError("VALIDATION_FAILED", "The plan has no price in that currency");
  const end = new Date(e.now);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return writeInvoice(tx, e, {
    planCode: sub.plan_code,
    currency,
    netMinor: Number(sub.amount),
    periodStart: e.now,
    periodEnd: end,
    usagePeriod: null,
    lines: null,
    reason,
  });
}

interface InvoiceDraft {
  planCode: string;
  currency: string;
  netMinor: number;
  periodStart: Date;
  periodEnd: Date;
  usagePeriod: string | null;
  lines: object | null;
  reason: string;
}

/** The one numbering/VAT/insert path (plan and usage invoices). Takes the gapless number last-but-one so the lock is short. */
async function writeInvoice(
  tx: TxHandle,
  e: Env,
  d: InvoiceDraft,
): Promise<{ body: ReturnType<typeof view>; audit: AuditDraft[]; events: OutboxEvent[] }> {
  const { currency, reason } = d;
  const sub = { plan_code: d.planCode };
  const cfg = await readSettings(tx);
  const vat = await tx.query<{ value: number }>(
    "select value from billing.settings where key = 'vat_rate_bps'",
  );
  const p = priceInvoice(d.netMinor, currency, vat.rows[0]?.value ?? DEFAULT_VAT_BPS);
  const due = new Date(e.now.getTime() + cfg.invoiceDueDays * 86_400_000);
  const id = e.ids.uuidv7();
  // The counter row stays locked until this tx ends: concurrent issuers queue, a rollback returns the number.
  const n = await tx.query<{ n: string }>("select billing.next_invoice_number() as n");
  const number = Number(n.rows[0]?.n);
  await tx.query(
    `insert into billing.invoices (tenant_id, id, number, plan_code, currency, subtotal_minor, vat_rate_bps, vat_minor,
       total_minor, issued_at, due_at, period_start, period_end, usage_period, lines)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      e.tenantId,
      id,
      number,
      sub.plan_code,
      currency,
      p.subtotalMinor,
      vat.rows[0]?.value ?? DEFAULT_VAT_BPS,
      p.vatMinor,
      p.totalMinor,
      e.now,
      due,
      d.periodStart,
      d.periodEnd,
      d.usagePeriod,
      d.lines === null ? null : JSON.stringify(d.lines),
    ],
  );
  // payment_due_at = due date of the OLDEST unpaid invoice. Index: subscriptions_tenant_uq.
  await tx.query(
    `update billing.subscriptions set payment_due_at = least(coalesce(payment_due_at, $2), $2) where tenant_id = $1`,
    [e.tenantId, due],
  );
  const row = await tx.query<InvoiceRow>(
    `select ${COLS} from billing.invoices where tenant_id = $1 and id = $2`,
    [e.tenantId, id],
  );
  const created = row.rows[0];
  if (created === undefined) throw new DomainError("INTERNAL", "invoice vanished");
  return {
    body: view(created),
    audit: [
      {
        action: "billing.invoice.issued",
        entity: "billing.invoice",
        entityId: id,
        after: { number, currency, totalMinor: p.totalMinor, dueAt: due },
        reason,
      },
    ],
    events: [
      outbox(InvoiceIssuedV1, e, {
        tenantId: e.tenantId,
        invoiceId: id,
        number,
        currency,
        totalMinor: p.totalMinor,
        dueAt: due.toISOString(),
      }),
    ],
  };
}

export interface UsageLine {
  key: string;
  used: number;
  unitMinor: number;
  amountMinor: number;
}

/**
 * Bill one pay-as-you-go tenant for a closed month (inside the caller's tenant tx): lines = counter x unit price per key,
 * summed with `@wise-biz/money`, then the shared numbering/VAT path. Idempotent: an invoice for that period already
 * there (or a zero subtotal) returns null and writes nothing; invoices_usage_period_uq is the backstop.
 * Index: subscriptions_tenant_uq; plan_unit_prices_pkey; usage_counters_pkey; invoices_usage_period_uq.
 */
export async function issueUsageInvoice(
  tx: TxHandle,
  e: Env,
  period: string,
): Promise<{ number: number; totalMinor: number; lines: UsageLine[] } | null> {
  const s = await tx.query<{
    plan_id: string;
    plan_code: string;
    mode: string;
    currency: string | null;
  }>(
    `select s.plan_id, p.code as plan_code, p.billing_mode as mode, s.billing_currency as currency
       from billing.subscriptions s join billing.plans p on p.id = s.plan_id
      where s.tenant_id = $1 and s.status <> 'canceled' for update of s`,
    [e.tenantId],
  );
  const sub = s.rows[0];
  if (sub?.mode !== "payg" || sub.currency === null) return null;
  const cur = sub.currency;
  const dup = await tx.query(
    "select 1 from billing.invoices where tenant_id = $1 and usage_period = $2",
    [e.tenantId, period],
  );
  if (dup.rows.length > 0) return null;
  const used = await tx.query<{ key: string; used: string; unit: string }>(
    `select c.key, c.used, u.amount_minor as unit
       from billing.usage_counters c
       join billing.plan_unit_prices u on u.plan_id = $2 and u.currency = $4 and u.key = c.key
      where c.tenant_id = $1 and c.period = $3 and c.used > 0 order by c.key`,
    [e.tenantId, sub.plan_id, period, sub.currency],
  );
  const lines: UsageLine[] = used.rows.map((r) => ({
    key: r.key,
    used: Number(r.used),
    unitMinor: Number(r.unit),
    amountMinor: multiply(money(Number(r.unit), cur), Number(r.used)).minor,
  }));
  const net = lines.reduce((acc, l) => add(acc, money(l.amountMinor, cur)), money(0, cur));
  if (net.minor <= 0) return null;
  const start = new Date(`${period}T00:00:00Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const r = await writeInvoice(tx, e, {
    planCode: sub.plan_code,
    currency: cur,
    netMinor: net.minor,
    periodStart: start,
    periodEnd: end,
    usagePeriod: period,
    lines,
    reason: `usage ${period}`,
  });
  await appendAudit(
    tx,
    r.audit.map((a) => ({
      ...a,
      actorType: "system",
      actorId: e.actor.id,
      requestId: e.requestId,
    })),
  );
  await appendOutbox(tx, r.events);
  return { number: r.body.number, totalMinor: r.body.totalMinor, lines };
}

/**
 * Mark an invoice paid and restore the subscription (same audit + outbox path as the lifecycle job's transitions).
 * Idempotent: an already-paid invoice returns `paid: false` and writes nothing. Past due / grace / suspended go back to
 * active only when no other open invoice is overdue; `payment_due_at` becomes the oldest remaining due date or null.
 */
export async function settleInvoice(
  tx: TxHandle,
  e: Env,
  invoiceId: string,
  via: "pay_link" | "bank_transfer",
  ref: string,
  reason: string | undefined,
): Promise<{ paid: boolean; number: number; audit: AuditDraft[]; events: OutboxEvent[] }> {
  // Lock the subscription first (one lock order for every settle/issue). Index: subscriptions_tenant_uq.
  const s = await tx.query<{ id: string; status: string }>(
    "select id, status from billing.subscriptions where tenant_id = $1 for update",
    [e.tenantId],
  );
  const sub = s.rows[0];
  const inv = await tx.query<{ status: string; number: string }>(
    "select status, number from billing.invoices where tenant_id = $1 and id = $2 for update",
    [e.tenantId, invoiceId],
  );
  if (sub === undefined || inv.rows[0] === undefined)
    throw new DomainError("NOT_FOUND", "Invoice not found");
  const number = Number(inv.rows[0].number);
  if (inv.rows[0].status === "paid") return { paid: false, number, audit: [], events: [] };

  await tx.query(
    `update billing.invoices set status = 'paid', paid_at = $3, paid_via = $4, paid_ref = $5
      where tenant_id = $1 and id = $2`,
    [e.tenantId, invoiceId, e.now, via, ref],
  );
  // Index: invoices_open_idx (tenant_id, due_at) where status = 'open'.
  const left = await tx.query<{ next_due: Date | null; overdue: string }>(
    `select min(due_at) as next_due, count(*) filter (where due_at <= $2) as overdue
       from billing.invoices where tenant_id = $1 and status = 'open'`,
    [e.tenantId, e.now],
  );
  const restore =
    ["past_due", "grace", "suspended"].includes(sub.status) &&
    Number(left.rows[0]?.overdue ?? 0) === 0;
  const u = await tx.query<{ entitlements_version: number }>(
    `update billing.subscriptions
        set payment_due_at = $2,
            status = case when $3 then 'active' else status end,
            status_since = case when $3 then $4::timestamptz else status_since end,
            suspension_notice_sent_at = case when $3 then null else suspension_notice_sent_at end
      where tenant_id = $1 returning entitlements_version`,
    [e.tenantId, left.rows[0]?.next_due ?? null, restore, e.now],
  );
  const events = [outbox(InvoicePaidV1, e, { tenantId: e.tenantId, invoiceId, number, via })];
  const audit: AuditDraft[] = [
    {
      action: "billing.invoice.paid",
      entity: "billing.invoice",
      entityId: invoiceId,
      before: { status: "open" },
      after: { status: "paid", via, ref },
      ...(reason === undefined ? {} : { reason }),
    },
  ];
  if (restore) {
    events.push(
      outbox(SubscriptionStatusChangedV1, e, {
        tenantId: e.tenantId,
        from: sub.status,
        to: "active",
        nextStepAt: null,
      }),
      outbox(EntitlementsChangedV1, e, {
        tenantId: e.tenantId,
        version: u.rows[0]?.entitlements_version ?? 1,
      }),
    );
    audit.push({
      action: "billing.subscription.status_changed",
      entity: "billing.subscription",
      entityId: sub.id,
      before: { status: sub.status },
      after: { status: "active" },
    });
  }
  return { paid: true, number, audit, events };
}

const PayBody = z.strictObject({ invoiceId: z.string().min(1).max(64) });
const ListQuery = z.object({
  cursor: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

const logger = {
  info: (obj: object, msg: string) =>
    process.stderr.write(`${JSON.stringify({ level: "info", msg, ...obj })}\n`),
};

/** Tenant-facing invoices (view, pay link) and the gateway webhook. All commands allow a suspended tenant (it must be able to pay). */
export function mountInvoiceRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  gateway: InvoiceGateway | undefined,
  onChanged: (tenantId: string) => void,
): void {
  app.get("/v1/billing/invoices", async (c) => {
    authorize(c as Context<AppEnv>, "billing:view");
    const t = requireTenant(c as Context<AppEnv>);
    const q = ListQuery.safeParse(c.req.query());
    if (!q.success) throw new DomainError("VALIDATION_FAILED", "invalid query");
    // Keyset on number. Index: invoices_tenant_number_idx.
    const r = await withTenantTx(deps.pool, t, (tx) =>
      tx.query<InvoiceRow>(
        `select ${COLS} from billing.invoices where tenant_id = $1 and ($2::bigint is null or number < $2)
          order by number desc limit $3`,
        [t.tenantId, q.data.cursor ?? null, q.data.limit + 1],
      ),
    );
    const page = r.rows.slice(0, q.data.limit).map(view);
    const more = r.rows.length > q.data.limit;
    return c.json({ items: page, nextCursor: more ? (page.at(-1)?.number ?? null) : null }, 200);
  });

  app.get("/v1/billing/invoices/:id", async (c) => {
    authorize(c as Context<AppEnv>, "billing:view");
    const t = requireTenant(c as Context<AppEnv>);
    const r = await withTenantTx(deps.pool, t, (tx) =>
      tx.query<InvoiceRow>(
        `select ${COLS} from billing.invoices where tenant_id = $1 and id = $2`,
        [t.tenantId, c.req.param("id")],
      ),
    );
    if (r.rows[0] === undefined) throw new DomainError("NOT_FOUND", "Invoice not found");
    return c.json(view(r.rows[0]), 200);
  });

  // Pay link: one gateway payment per invoice (idempotency key = invoice id), so repeat calls return the same URL.
  app.post("/v1/billing/invoices/pay", async (c) => {
    const res = await runCommand(c, deps, {
      permission: "billing:manage",
      allowSuspended: true,
      input: PayBody,
      handler: async (tx, b, ctx) => {
        if (gateway === undefined)
          throw new DomainError(
            "CONFLICT",
            "Online payment is not available; pay by bank transfer",
          );
        const r = await tx.query<{
          status: string;
          currency: string;
          total_minor: string;
          due_at: Date;
          pay_url: string | null;
        }>(
          `select status, currency, total_minor, due_at, pay_url from billing.invoices
            where tenant_id = $1 and id = $2 for update`,
          [ctx.tenant.tenantId, b.invoiceId],
        );
        const inv = r.rows[0];
        if (inv === undefined) throw new DomainError("NOT_FOUND", "Invoice not found");
        if (inv.status !== "open") throw new DomainError("CONFLICT", "Invoice is already paid");
        let url = inv.pay_url;
        if (url === null) {
          // shortcut: the gateway call runs inside the tx (row locked) so two taps cannot open two payments;
          // the idempotency key makes a retry after a lost answer safe. Upgrade: move to an outbox job if latency matters.
          const g = await gateway.adapter.createIntent({
            intentId: b.invoiceId,
            amountMinor: Number(inv.total_minor),
            currency: inv.currency,
            method: "card_online",
            returnUrl: gateway.returnUrl,
            expiresAt: new Date(ctx.now.getTime() + 24 * 3_600_000),
            idempotencyKey: b.invoiceId,
          });
          if (g.redirectUrl === undefined)
            throw new DomainError("CONFLICT", "The gateway returned no payment page");
          url = g.redirectUrl;
          await tx.query(
            `update billing.invoices set provider = $3, provider_ref = $4, pay_url = $5 where tenant_id = $1 and id = $2`,
            [ctx.tenant.tenantId, b.invoiceId, gateway.adapter.provider, g.providerRef, url],
          );
        }
        return {
          status: 200,
          body: { url },
          audit: [
            {
              action: "billing.invoice.pay_link",
              entity: "billing.invoice",
              entityId: b.invoiceId,
            },
          ],
          noEvents: true,
        };
      },
    });
    return res;
  });

  // Public: no session. Raw bytes are verified (constant time) BEFORE any parse, inside the adapter.
  app.post("/v1/billing/webhooks/:provider", async (c) => {
    if (gateway?.adapter.provider !== c.req.param("provider"))
      throw new DomainError("NOT_FOUND", "Not found");
    const raw = new Uint8Array(await c.req.arrayBuffer());
    const now = new Date(deps.clock.now());
    let ev;
    try {
      ev = await gateway.adapter.parseWebhook(raw, (n) => c.req.header(n), now);
    } catch (err) {
      if (err instanceof WebhookSignatureError) {
        logger.info({ provider: gateway.adapter.provider }, "billing webhook: rejected");
        return c.json({ error: "webhook rejected" }, 400);
      }
      throw err;
    }
    if (ev.type !== "payment.succeeded") return c.json({ ok: true as const }, 200);
    // Index: invoices_ref_uq (provider, provider_ref), through the definer function (no session, no tenant yet).
    const found = await deps.pool.query<{ t: string | null }>(
      "select billing.invoice_for_ref($1, $2) as t",
      [gateway.adapter.provider, ev.providerRef],
    );
    const tenantId = found.rows[0]?.t ?? null;
    if (tenantId === null)
      return c.json({ error: "unknown reference" }, 503, { "retry-after": "30" });
    const requestId = c.get("requestId");
    await withTenantTx(deps.pool, { tenantId, userId: SYSTEM_ACTOR, requestId }, async (tx) => {
      const r = await tx.query<{ id: string; currency: string; total_minor: string }>(
        "select id, currency, total_minor from billing.invoices where tenant_id = $1 and provider = $2 and provider_ref = $3",
        [tenantId, gateway.adapter.provider, ev.providerRef],
      );
      const inv = r.rows[0];
      if (inv === undefined) return;
      if (inv.currency !== ev.currency || Number(inv.total_minor) !== ev.amountMinor) {
        logger.info(
          { tenant_id: tenantId, invoice_id: inv.id },
          "billing webhook: amount mismatch, not settled",
        );
        return;
      }
      const out = await settleInvoice(
        tx,
        { tenantId, now, ids: deps.ids, requestId, actor: { type: "system", id: SYSTEM_ACTOR } },
        inv.id,
        "pay_link",
        ev.providerRef,
        undefined,
      );
      if (!out.paid) return;
      await appendAudit(
        tx,
        out.audit.map((a) => ({
          ...a,
          actorType: "system" as const,
          actorId: SYSTEM_ACTOR,
          requestId,
        })),
      );
      await appendOutbox(tx, out.events);
    });
    onChanged(tenantId);
    return c.json({ ok: true as const }, 200);
  });
}

const BASE = "/v1/platform/billing/invoices";

/** Staff: issue an invoice, mark a bank transfer paid. Guarded by `staffOnly` (404 for anyone else). */
export function mountPlatformInvoiceRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  staffOnly: MiddlewareHandler<AppEnv>,
  onChanged: (tenantId: string) => void,
): void {
  app.use(`${BASE}/*`, staffOnly);
  const env = (ctx: CommandContext, tenantId: string): Env => ({
    tenantId,
    now: ctx.now,
    ids: ctx.ids,
    requestId: ctx.requestId,
    actor: { type: "user", id: ctx.userId },
  });

  // Drop the tenant's cached entitlements after commit (status may have changed), as the other platform commands do.
  const afterCommit = async (c: Context<AppEnv>, res: Response): Promise<Response> => {
    const raw: unknown = await c.req.json().catch(() => null);
    const t = (raw as { tenantId?: unknown } | null)?.tenantId;
    if (res.ok && typeof t === "string") onChanged(t);
    return res;
  };

  app.post(BASE, async (c) => {
    const res = await runCommand(c, deps, {
      bootstrapTenantId: (i) => i.tenantId,
      allowSuspended: true,
      input: IssueInvoiceBody,
      handler: async (tx, b, ctx) => {
        const out = await issueInvoice(tx, env(ctx, b.tenantId), b.currency, b.reason);
        return { status: 201, body: out.body, audit: out.audit, events: out.events };
      },
    });
    return afterCommit(c, res);
  });

  app.post(`${BASE}/mark-paid`, async (c) => {
    const res = await runCommand(c, deps, {
      bootstrapTenantId: (i) => i.tenantId,
      allowSuspended: true,
      input: MarkPaidBody,
      handler: async (tx, b, ctx) => {
        const out = await settleInvoice(
          tx,
          env(ctx, b.tenantId),
          b.invoiceId,
          "bank_transfer",
          b.reference,
          b.reason,
        );
        // Already paid: nothing changed, so an audit row records only the staff attempt (no event).
        if (!out.paid)
          return {
            status: 200,
            body: { id: b.invoiceId, number: out.number, alreadyPaid: true },
            audit: [
              {
                action: "billing.invoice.mark_paid_noop",
                entity: "billing.invoice",
                entityId: b.invoiceId,
                reason: b.reason,
              },
            ],
            noEvents: true,
          };
        return {
          status: 200,
          body: { id: b.invoiceId, number: out.number, alreadyPaid: false },
          audit: out.audit,
          events: out.events,
        };
      },
    });
    return afterCommit(c, res);
  });
}
