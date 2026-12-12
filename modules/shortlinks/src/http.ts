import { normalizeReceiptCode, renderHtml } from "@wise-biz/receipt";

import { ReceiptSnapshot, toReceiptDoc } from "./snapshot.ts";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { ObjectStore } from "@wise-biz/storage";
import type pg from "pg";

/**
 * The public receipt page is served to anyone with the link: no store-side data, no tenant, not indexed. The CSP
 * allows only inline styles (the renderer's CSS); no scripts, no frames, and images only on a page that shows the
 * business logo (LOGO_PAGE_CSP).
 */
export const PAGE_HEADERS = {
  "Cache-Control": "private, max-age=300",
  "X-Robots-Tag": "noindex",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
} as const;

const LOGO_PAGE_CSP = `${PAGE_HEADERS["Content-Security-Policy"]}; img-src 'self'`;
const IMAGE_TYPE: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
};

/** One body for every miss (unknown or malformed code), so the response is no oracle for code existence. */
const NOT_FOUND_HTML = `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Receipt not found</title>
<style>body{font:15px/1.4 system-ui,sans-serif;margin:0;background:#f4f4f4;color:#111}main{max-width:380px;margin:16px auto;background:#fff;padding:20px;border-radius:8px;text-align:center}</style></head>
<body><main><h1>Receipt not found</h1><p>Check the link and try again.</p></main></body></html>`;

/**
 * Public lookup through SECURITY DEFINER functions: there is no tenant on this request, and wb_app has no table
 * privilege. The receipt and its tenant's logo in one round trip. The logo is the object key the receipt-links consumer projected
 * from theming.logo.changed; undefined when the tenant has none.
 */
async function findReceiptWithLogo(
  pool: pg.Pool,
  code: string,
): Promise<{ snapshot: ReceiptSnapshot; logo?: { key: string; version: number } } | undefined> {
  const r = await pool.query<{
    snapshot: unknown;
    light_key: string | null;
    version: number | null;
  }>(
    `select s.snapshot, l.light_key, l.version
       from (select shortlinks.receipt_by_code($1) as snapshot) s
       left join shortlinks.logo_by_code($1) l on true`,
    [code],
  );
  const row = r.rows[0];
  if (row?.snapshot === null || row?.snapshot === undefined) return undefined;
  const snapshot = ReceiptSnapshot.parse(row.snapshot);
  return row.light_key === null || row.version === null
    ? { snapshot }
    : { snapshot, logo: { key: row.light_key, version: row.version } };
}

async function findLogoKey(pool: pg.Pool, code: string): Promise<string | undefined> {
  const r = await pool.query<{ light_key: string }>(
    "select light_key from shortlinks.logo_by_code($1)",
    [code],
  );
  return r.rows[0]?.light_key;
}

/**
 * GET /r/:code: no auth, no tenant. Malformed codes never reach the database. With an object store the page shows the
 * business logo, served by GET /r/:code/logo from the same origin (the bucket stays private). Every miss on either
 * route is the same 404.
 */
export function mountReceiptPage(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  store?: ObjectStore,
): void {
  app.get("/r/:code", async (c) => {
    const code = normalizeReceiptCode(c.req.param("code"));
    if (code === undefined) return c.html(NOT_FOUND_HTML, 404, PAGE_HEADERS);
    const found = await findReceiptWithLogo(deps.pool, code);
    if (found === undefined) return c.html(NOT_FOUND_HTML, 404, PAGE_HEADERS);
    const doc = toReceiptDoc(found.snapshot);
    if (store === undefined || found.logo === undefined)
      return c.html(renderHtml(doc, { timeZone: "UTC" }), 200, PAGE_HEADERS);
    // ?v= changes with every new logo, so the five-minute cache never shows a stale one after a change.
    const logoUrl = `/r/${code}/logo?v=${String(found.logo.version)}`;
    return c.html(renderHtml(doc, { timeZone: "UTC", logoUrl }), 200, {
      ...PAGE_HEADERS,
      "Content-Security-Policy": LOGO_PAGE_CSP,
    });
  });

  if (store === undefined) return;
  // shortcut: no rate limit, like every public read in apps/api; add one if logo egress ever shows up in the bill.
  app.get("/r/:code/logo", async (c) => {
    const code = normalizeReceiptCode(c.req.param("code"));
    const key = code === undefined ? undefined : await findLogoKey(deps.pool, code);
    const ext = key?.slice(key.lastIndexOf(".") + 1);
    const type = ext === undefined ? undefined : IMAGE_TYPE[ext];
    const stream = key === undefined || type === undefined ? null : await store.get(key);
    if (stream === null) return c.html(NOT_FOUND_HTML, 404, PAGE_HEADERS);
    return c.body(stream, 200, {
      "Content-Type": type ?? "application/octet-stream",
      "Cache-Control": PAGE_HEADERS["Cache-Control"],
      "X-Robots-Tag": PAGE_HEADERS["X-Robots-Tag"],
      "Referrer-Policy": PAGE_HEADERS["Referrer-Policy"],
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    });
  });
}
