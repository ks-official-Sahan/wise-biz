import { randomBytes } from "node:crypto";

import { withTenantTx } from "@wise-biz/db";
import { isDomainError } from "@wise-biz/errors";
import { format, money } from "@wise-biz/money";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { TxHandle } from "@wise-biz/db";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type pg from "pg";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32, as @wise-biz/receipt
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** What payments hands the issuer, inside its command transaction (structurally payments' PayLink). */
export interface PayLinkInput {
  id: string;
  tenantId: string;
  orderId: string;
  amountMinor: number | null;
  expiresAt: Date;
  createdBy: string;
  now: Date;
}

export interface PayCtx {
  readonly tenantId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

/** The payments port the page needs (payments' `links` facet satisfies it). */
export interface PayLinkPayments {
  quote(
    tx: TxHandle,
    tenantId: string,
    link: { orderId: string; amountMinor: number | null },
  ): Promise<{ currency: string; amountMinor: number } | undefined>;
  open(
    tx: TxHandle,
    t: PayCtx,
    link: { id: string; orderId: string; amountMinor: number | null },
  ): Promise<string>;
  redirect(
    pool: pg.Pool,
    t: PayCtx,
    intentId: string,
    returnUrl: string,
    log: { error(o: object, m?: string): void },
  ): Promise<string | undefined>;
}

/** Inserts the link in the caller's tenant transaction; wb_app may INSERT, nothing else. 130 random bits. */
/** A pay link as staff see it: no code. */
export interface PayLinkView {
  id: string;
  orderId: string;
  amountMinor: number | null;
  expiresAt: Date;
  createdAt: Date;
  revokedAt: Date | null;
}

interface ViewRow {
  id: string;
  order_id: string;
  amount_minor: string | null;
  expires_at: Date;
  created_at: Date;
  revoked_at: Date | null;
}
const VIEW_COLS =
  "id, order_id, amount_minor::text as amount_minor, expires_at, created_at, revoked_at";
const toView = (r: ViewRow): PayLinkView => ({
  id: r.id,
  orderId: r.order_id,
  amountMinor: r.amount_minor === null ? null : Number(r.amount_minor),
  expiresAt: r.expires_at,
  createdAt: r.created_at,
  revokedAt: r.revoked_at,
});

export function createPayLinkIssuer(baseUrl: string): {
  issue(tx: TxHandle, link: PayLinkInput): Promise<{ code: string; url: string }>;
  list(tx: TxHandle, tenantId: string, orderId: string): Promise<PayLinkView[]>;
  revoke(
    tx: TxHandle,
    tenantId: string,
    id: string,
    by: string,
    now: Date,
  ): Promise<{ row: PayLinkView; revoked: boolean } | undefined>;
} {
  return {
    list: async (tx, tenantId, orderId) =>
      (
        await tx.query<ViewRow>(
          `select ${VIEW_COLS} from shortlinks.pay_links
            where tenant_id = $1 and order_id = $2 order by created_at desc, id desc limit 100`,
          [tenantId, orderId],
        )
      ).rows.map(toView),
    revoke: async (tx, tenantId, id, by, now) => {
      const u = await tx.query<ViewRow>(
        `update shortlinks.pay_links set revoked_at = $3, revoked_by = $4
          where tenant_id = $1 and id = $2 and revoked_at is null returning ${VIEW_COLS}`,
        [tenantId, id, now, by],
      );
      const hit = u.rows[0];
      if (hit !== undefined) return { row: toView(hit), revoked: true };
      const r = await tx.query<ViewRow>(
        `select ${VIEW_COLS} from shortlinks.pay_links where tenant_id = $1 and id = $2`,
        [tenantId, id],
      );
      const was = r.rows[0];
      return was === undefined ? undefined : { row: toView(was), revoked: false };
    },
    issue: async (tx, link) => {
      const code = Array.from(randomBytes(26), (b) => ALPHABET[b & 31]).join("");
      await tx.query(
        `insert into shortlinks.pay_links (tenant_id, id, code, order_id, amount_minor, expires_at, created_by, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          link.tenantId,
          link.id,
          code,
          link.orderId,
          link.amountMinor,
          link.expiresAt,
          link.createdBy,
          link.now,
        ],
      );
      return { code, url: `${baseUrl}/p/${code}` };
    },
  };
}

/** Codes are upper-case Crockford; people may type lower case, O for 0, I or L for 1. */
export function normalizePayCode(input: string): string | undefined {
  const c = input.trim().toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
  return CODE_RE.test(c) ? c : undefined;
}

/** Never cached (the amount changes as the order is paid), never framed, never indexed. */
export const PAY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
} as const;

const STYLE = `<style>:root{color-scheme:light dark}body{font:17px/1.5 system-ui,sans-serif;margin:0;background:#f4f4f4;color:#111}
main{max-width:400px;margin:32px auto;background:#fff;padding:24px;border-radius:8px;text-align:center}
h1{font-size:17px;font-weight:600;margin:0 0 8px}.amount{font-size:40px;font-weight:600;margin:0 0 24px;font-variant-numeric:tabular-nums}
p{margin:0 0 16px;color:#444}.note{font-size:15px;margin:16px 0 0}
button{width:100%;min-height:48px;padding:0 24px;font:600 17px/1 system-ui,sans-serif;border:0;border-radius:8px;background:#0b57d0;color:#fff;cursor:pointer;transition:transform 80ms ease-out}
button:hover{background:#0842a0}button:active{transform:scale(.98)}button:focus-visible{outline:2px solid #0b57d0;outline-offset:2px}
@media (prefers-color-scheme:dark){body{background:#121212;color:rgba(255,255,255,.87)}main{background:#1e1e1e;box-shadow:0 0 32px rgba(138,180,248,.08)}
p{color:rgba(255,255,255,.6)}button{background:#8ab4f8;color:#0b1a33}button:hover{background:#a8c7fa}button:focus-visible{outline-color:#8ab4f8}}
@media (prefers-reduced-motion:reduce){button{transition:none}button:active{transform:none}}</style>`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
${STYLE}</head>
<body><main>${body}</main></body></html>`;
}

/** One body for every miss (unknown, malformed or expired code), so the response is no oracle. */
const NOT_FOUND_HTML = page(
  "Payment link not found",
  "<h1>Payment link not found</h1><p>The link may have expired. Ask the store for a new one.</p>",
);
const NOTHING_DUE_HTML = page(
  "Nothing to pay",
  "<h1>Nothing to pay</h1><p>This order is paid or no longer open. You can close this page.</p>",
);
const UNAVAILABLE_HTML = page(
  "Payment unavailable",
  "<h1>Payment is unavailable right now</h1><p>Nothing was charged. Try again in a few minutes.</p>",
);

function payHtml(amount: string): string {
  return page(
    `Pay ${amount}`,
    `<h1>Amount due</h1><p class="amount">${amount}</p>
<form method="post"><button type="submit">Pay ${amount}</button></form>
<p class="note">You finish paying on the payment provider's page.</p>`,
  );
}

interface LinkRow {
  tenant_id: string;
  id: string;
  order_id: string;
  amount_minor: string | null;
  expires_at: Date;
}

/** Public lookup through the SECURITY DEFINER function; undefined for unknown, malformed or expired codes. */
async function findLink(
  deps: ModuleDeps,
  raw: string,
): Promise<
  { tenantId: string; id: string; orderId: string; amountMinor: number | null } | undefined
> {
  const code = normalizePayCode(raw);
  if (code === undefined) return undefined;
  const r = await deps.pool.query<LinkRow>("select * from shortlinks.pay_link_by_code($1)", [code]);
  const row = r.rows[0];
  if (row === undefined || row.expires_at.getTime() <= deps.clock.now()) return undefined;
  return {
    tenantId: row.tenant_id,
    id: row.id,
    orderId: row.order_id,
    amountMinor: row.amount_minor === null ? null : Number(row.amount_minor),
  };
}

/**
 * GET /p/:code shows what is due (read-only: no intent is opened by a link preview or a crawler). POST opens the
 * link's intent and 303s to the gateway. No auth; the tenant comes from the stored link, never from the request.
 */
export function mountPayPage(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  pay: { payments: PayLinkPayments; baseUrl: string },
): void {
  const { payments, baseUrl } = pay;

  app.get("/p/:code", async (c) => {
    const link = await findLink(deps, c.req.param("code"));
    if (link === undefined) return c.html(NOT_FOUND_HTML, 404, PAY_HEADERS);
    const quote = await withTenantTx(
      deps.pool,
      { tenantId: link.tenantId, requestId: c.get("requestId") },
      (tx) =>
        payments.quote(tx, link.tenantId, { orderId: link.orderId, amountMinor: link.amountMinor }),
    );
    if (quote === undefined) return c.html(NOTHING_DUE_HTML, 200, PAY_HEADERS);
    return c.html(
      payHtml(format(money(quote.amountMinor, quote.currency), "en-US")),
      200,
      PAY_HEADERS,
    );
  });

  app.post("/p/:code", async (c) => {
    const code = normalizePayCode(c.req.param("code"));
    const link = code === undefined ? undefined : await findLink(deps, code);
    if (code === undefined || link === undefined) return c.html(NOT_FOUND_HTML, 404, PAY_HEADERS);
    const t: PayCtx = {
      tenantId: link.tenantId,
      requestId: c.get("requestId"),
      now: new Date(deps.clock.now()),
      ids: deps.ids,
    };
    let intentId: string;
    try {
      intentId = await withTenantTx(deps.pool, t, (tx) =>
        payments.open(tx, t, { id: link.id, orderId: link.orderId, amountMinor: link.amountMinor }),
      );
    } catch (e) {
      // Paid, closed or gone since the page was shown: same answer as the GET would give now.
      if (isDomainError(e) && (e.code === "CONFLICT" || e.code === "NOT_FOUND"))
        return c.html(NOTHING_DUE_HTML, 200, PAY_HEADERS);
      throw e;
    }
    const url = await payments.redirect(
      deps.pool,
      t,
      intentId,
      `${baseUrl}/p/${code}`,
      c.get("logger"),
    );
    if (url === undefined) return c.html(UNAVAILABLE_HTML, 503, PAY_HEADERS);
    return c.body(null, 303, { ...PAY_HEADERS, Location: url });
  });
}
