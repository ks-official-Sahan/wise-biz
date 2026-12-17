import { OpenAPIHono } from "@hono/zod-openapi";
import { openEntitlements } from "@wise-biz/module-kit";
import { receiptCode } from "@wise-biz/receipt";
import { createMemoryStore } from "@wise-biz/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  applyReceiptLink,
  applyTenantLogo,
  createShortlinks,
  shortlinksModule,
} from "../src/index.ts";

import { clock, ids, inTenantTx, logoEvent, logoKey, saleEvent, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";
import type { AppEnv } from "@wise-biz/module-kit";

const T = "0192f8c6-0000-7000-8000-00000000000a";
const SALE = "0192f8c6-0000-7000-8000-000000000101";
const XSS_SALE = "0192f8c6-0000-7000-8000-000000000102";

let fx: Fixture;
let app: OpenAPIHono<AppEnv>;
let code: string;

beforeAll(async () => {
  fx = await setup();
  await inTenantTx(fx.worker, T, (c) => applyReceiptLink(c, saleEvent(T, SALE)));
  await inTenantTx(fx.worker, T, (c) =>
    applyReceiptLink(c, saleEvent(T, XSS_SALE, { sku: "<script>alert(1)</script>" })),
  );
  code = receiptCode(SALE);
  app = new OpenAPIHono<AppEnv>();
  shortlinksModule.routes(app, { pool: fx.pool, clock, ids, entitlements: openEntitlements });
});
afterAll(async () => {
  await fx.drop();
});

describe("GET /r/:code", () => {
  it("serves the receipt to anyone (no auth, no tenant) with the public headers", async () => {
    const res = await app.request(`/r/${code}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("private, max-age=300");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
    const body = await res.text();
    expect(body).toContain("INV-000123");
    expect(body).toContain("Cash");
    expect(body).not.toContain("customerId");
  });

  it("accepts a lower-case code (scanners and people)", async () => {
    expect((await app.request(`/r/${code.toLowerCase()}`)).status).toBe(200);
  });

  it("an unknown code and a malformed code both get the same 404 (no oracle)", async () => {
    const unknown = await app.request("/r/ZZZZZZZZZZ");
    const malformed = await app.request("/r/bad");
    expect(unknown.status).toBe(404);
    expect(malformed.status).toBe(404);
    const a = await unknown.text();
    const b = await malformed.text();
    expect(a).toBe(b);
    expect(a).toContain("Receipt not found");
    expect(malformed.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
  });

  it("escapes a hostile SKU: no raw script tag reaches the page", async () => {
    const res = await app.request(`/r/${receiptCode(XSS_SALE)}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("<script>");
    expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("the business logo on /r/:code", () => {
  const OTHER = "0192f8c6-0000-7000-8000-00000000000b";
  const OTHER_SALE = "0192f8c6-0000-7000-8000-000000000103";
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const store = createMemoryStore();
  let withStore: OpenAPIHono<AppEnv>;

  beforeAll(async () => {
    await store.put(logoKey(T, 2), PNG, "image/png");
    await inTenantTx(fx.worker, T, (c) => applyTenantLogo(c, logoEvent(T, 2, logoKey(T, 2))));
    // A tenant whose logo was removed: tombstone row, no key.
    await inTenantTx(fx.worker, OTHER, (c) => applyReceiptLink(c, saleEvent(OTHER, OTHER_SALE)));
    await inTenantTx(fx.worker, OTHER, (c) =>
      applyTenantLogo(c, logoEvent(OTHER, 1, logoKey(OTHER, 1))),
    );
    await inTenantTx(fx.worker, OTHER, (c) => applyTenantLogo(c, logoEvent(OTHER, 2, null)));
    withStore = new OpenAPIHono<AppEnv>();
    createShortlinks({ store }).routes(withStore, {
      pool: fx.pool,
      clock,
      ids,
      entitlements: openEntitlements,
    });
  });

  it("shows the logo from the receipt's own path and lets the CSP load only same-origin images", async () => {
    const res = await withStore.request(`/r/${code}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'",
    );
    const body = await res.text();
    expect(body).toContain(`<img src="/r/${code}/logo?v=2"`);
    expect(body).not.toContain("tenants/");
  });

  it("serves the logo bytes with the image type and locked-down headers", async () => {
    const res = await withStore.request(`/r/${code.toLowerCase()}/logo?v=2`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(res.headers.get("cache-control")).toBe("private, max-age=300");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  });

  it("a removed logo, an unknown or malformed code, and a missing object all get the receipt 404", async () => {
    const page = await withStore.request(`/r/${receiptCode(OTHER_SALE)}`);
    expect(await page.text()).not.toContain("<img");
    expect(page.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
    const misses = [`/r/${receiptCode(OTHER_SALE)}/logo`, "/r/ZZZZZZZZZZ/logo", "/r/bad/logo"];
    // The row points at an object the bucket no longer has.
    const empty = new OpenAPIHono<AppEnv>();
    createShortlinks({ store: createMemoryStore() }).routes(empty, {
      pool: fx.pool,
      clock,
      ids,
      entitlements: openEntitlements,
    });
    const bodies = await Promise.all([
      ...misses.map((m) => withStore.request(m)),
      empty.request(`/r/${code}/logo`),
    ]).then((rs) => Promise.all(rs.map(async (r) => [r.status, await r.text()] as const)));
    for (const [status, text] of bodies) {
      expect(status).toBe(404);
      expect(text).toBe(bodies[0]?.[1]);
    }
  });

  it("without a store the page stays text-only and has no logo route", async () => {
    const res = await app.request(`/r/${code}`);
    expect(await res.text()).not.toContain("<img");
    expect((await app.request(`/r/${code}/logo`)).status).toBe(404);
  });
});
