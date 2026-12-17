import { OpenAPIHono } from "@hono/zod-openapi";
import { withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { openEntitlements } from "@wise-biz/module-kit";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createPayLinkIssuer, createShortlinks, shortlinksModule } from "../src/index.ts";

import { clock, ids, inTenantTx, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";
import type { PayLinkPayments } from "../src/index.ts";
import type { AppEnv } from "@wise-biz/module-kit";

const T = "0192f8c6-0000-7000-8000-00000000000a";
const ORDER = "0192f8c6-0000-7000-8000-000000000201";
const BASE = "https://pay.example";
const DAY = 24 * 60 * 60 * 1000;

interface Calls {
  quote: { tenantId: string; setting: string; link: unknown }[];
  open: { tenantId: string; link: unknown }[];
  redirect: { intentId: string; returnUrl: string }[];
}

let fx: Fixture;
let calls: Calls;
let due: { currency: string; amountMinor: number } | undefined;
let openError: Error | undefined;
let gatewayUrl: string | undefined;

const payments: PayLinkPayments = {
  quote: async (tx, tenantId, link) => {
    const r = await tx.query<{ t: string }>("select current_setting('app.tenant_id') as t");
    calls.quote.push({ tenantId, setting: r.rows[0]?.t ?? "", link });
    return due;
  },
  open: (_tx, t, link) => {
    calls.open.push({ tenantId: t.tenantId, link });
    return openError === undefined ? Promise.resolve("intent-1") : Promise.reject(openError);
  },
  redirect: (_pool, _t, intentId, returnUrl) => {
    calls.redirect.push({ intentId, returnUrl });
    return Promise.resolve(gatewayUrl);
  },
};

const issuer = createPayLinkIssuer(BASE);

function mount(
  module = createShortlinks({ pay: { payments, baseUrl: BASE } }),
): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();
  // The kernel sets these on every request (apps/api); the module reads them.
  app.use(async (c, next) => {
    c.set("requestId", uuidv7());
    c.set("logger", { error: () => undefined } as never);
    await next();
  });
  module.routes(app, { pool: fx.pool, clock, ids, entitlements: openEntitlements });
  return app;
}

async function issue(
  over: { amountMinor?: number | null; expiresAt?: number; now?: number } = {},
): Promise<{
  id: string;
  code: string;
  url: string;
}> {
  const id = uuidv7();
  const out = await withTenantTx(fx.pool, { tenantId: T, requestId: uuidv7() }, (tx) =>
    issuer.issue(tx, {
      id,
      tenantId: T,
      orderId: ORDER,
      amountMinor: over.amountMinor === undefined ? 1250 : over.amountMinor,
      expiresAt: new Date(over.expiresAt ?? clock.now() + 7 * DAY),
      createdBy: uuidv7(),
      now: new Date(over.now ?? clock.now() - DAY),
    }),
  );
  return { id, ...out };
}

beforeAll(async () => {
  fx = await setup();
});
afterAll(async () => {
  await fx.drop();
});
beforeEach(() => {
  calls = { quote: [], open: [], redirect: [] };
  due = { currency: "USD", amountMinor: 1250 };
  openError = undefined;
  gatewayUrl = "https://gateway.example/session/abc";
});

describe("pay link issuer", () => {
  it("stores the link and returns a 26-character code under the base URL", async () => {
    const link = await issue();
    expect(link.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(link.url).toBe(`${BASE}/p/${link.code}`);
    // FORCE RLS binds the owner too: read back inside the link's tenant.
    const r = await inTenantTx(fx.migrator, T, (c) =>
      c.query<{ order_id: string; amount_minor: string }>(
        "select order_id, amount_minor from shortlinks.pay_links where id = $1",
        [link.id],
      ),
    );
    expect(r.rows).toEqual([{ order_id: ORDER, amount_minor: "1250" }]);
  });

  it("wb_app cannot read the code column: lookups go through the definer function only", async () => {
    await expect(
      withTenantTx(fx.pool, { tenantId: T, requestId: uuidv7() }, (tx) =>
        tx.query("select code from shortlinks.pay_links"),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("refuses a link that expires before it was made", async () => {
    await expect(issue({ now: clock.now(), expiresAt: clock.now() })).rejects.toThrow(
      /pay_links_expiry_check/,
    );
  });

  it("lists an order's links newest first, without codes, and only in the caller's tenant", async () => {
    const order = uuidv7();
    const inT = <R>(tenantId: string, fn: Parameters<typeof withTenantTx<R>>[2]) =>
      withTenantTx(fx.pool, { tenantId, requestId: uuidv7() }, fn);
    const mk = (now: number) =>
      inT(T, (tx) =>
        issuer.issue(tx, {
          id: uuidv7(),
          tenantId: T,
          orderId: order,
          amountMinor: null,
          expiresAt: new Date(now + DAY),
          createdBy: uuidv7(),
          now: new Date(now),
        }),
      );
    await mk(clock.now() - 2 * DAY);
    await mk(clock.now() - DAY);
    const rows = await inT(T, (tx) => issuer.list(tx, T, order));
    expect(rows.map((r) => r.createdAt.getTime())).toEqual([
      clock.now() - DAY,
      clock.now() - 2 * DAY,
    ]);
    expect(rows[0]).toMatchObject({
      orderId: order,
      amountMinor: null,
      expiresAt: new Date(clock.now()),
      createdAt: new Date(clock.now() - DAY),
      revokedAt: null,
    });
    const other = "0192f8c6-0000-7000-8000-00000000000b";
    expect(await inT(other, (tx) => issuer.list(tx, T, order))).toEqual([]);
  });

  it("revokes once, reports a second revoke, misses an unknown id, and the page then 404s", async () => {
    const link = await issue();
    const by = uuidv7();
    const at = new Date(clock.now());
    const go = (id: string) =>
      withTenantTx(fx.pool, { tenantId: T, requestId: uuidv7() }, (tx) =>
        issuer.revoke(tx, T, id, by, at),
      );
    expect(await go(link.id)).toMatchObject({ revoked: true, row: { id: link.id, revokedAt: at } });
    expect(await go(link.id)).toMatchObject({ revoked: false, row: { revokedAt: at } });
    expect(await go(uuidv7())).toBeUndefined();
    const res = await mount().request(`/p/${link.code}`);
    expect(res.status).toBe(404);
    expect(calls.quote).toEqual([]);
    const r = await inTenantTx(fx.migrator, T, (c) =>
      c.query<{ revoked_by: string }>("select revoked_by from shortlinks.pay_links where id = $1", [
        link.id,
      ]),
    );
    expect(r.rows).toEqual([{ revoked_by: by }]);
    // The app role may UPDATE the revoke columns, so the database itself refuses to un-revoke.
    await expect(
      withTenantTx(fx.pool, { tenantId: T, requestId: uuidv7() }, (tx) =>
        tx.query(
          "update shortlinks.pay_links set revoked_at = null, revoked_by = null where id = $1",
          [link.id],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("lists an order's links from pay_links_order_idx without a sort", async () => {
    await issue();
    const r = await withTenantTx(fx.pool, { tenantId: T, requestId: uuidv7() }, async (tx) => {
      await tx.query("set local enable_seqscan = off");
      return tx.query<{ "QUERY PLAN": string }>(
        `explain select id from shortlinks.pay_links
          where tenant_id = $1 and order_id = $2 order by created_at desc, id desc limit 100`,
        [T, ORDER],
      );
    });
    const plan = r.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("pay_links_order_idx");
    expect(plan).not.toMatch(/\bSort\b/);
  });
});

describe("GET /p/:code", () => {
  it("shows the amount and a Pay button; opens nothing; tenant comes from the stored link", async () => {
    const link = await issue();
    const res = await mount().request(`/p/${link.code.toLowerCase()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    );
    const body = await res.text();
    expect(body).toContain('<form method="post">');
    expect(body).toContain("Pay $12.50");
    expect(calls.open).toEqual([]);
    expect(calls.quote).toEqual([
      { tenantId: T, setting: T, link: { orderId: ORDER, amountMinor: 1250 } },
    ]);
  });

  it("an open-amount link passes null through", async () => {
    const link = await issue({ amountMinor: null });
    await mount().request(`/p/${link.code}`);
    expect(calls.quote[0]?.link).toEqual({ orderId: ORDER, amountMinor: null });
  });

  it("nothing due: a 200 page without a form", async () => {
    const link = await issue();
    due = undefined;
    const res = await mount().request(`/p/${link.code}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Nothing to pay");
    expect(body).not.toContain("<form");
  });

  it("unknown, malformed and expired codes get the same 404 (no oracle) and touch no tenant", async () => {
    const expired = await issue({ expiresAt: clock.now() });
    const app = mount();
    const bodies = await Promise.all(
      [`/p/${"Z".repeat(26)}`, "/p/bad", `/p/${expired.code}`].map(async (path) => {
        const res = await app.request(path);
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe("no-store");
        return res.text();
      }),
    );
    expect(new Set(bodies).size).toBe(1);
    expect(calls.quote).toEqual([]);
  });

  it("is 404 when the module has no payments port", async () => {
    const link = await issue();
    const res = await mount(shortlinksModule).request(`/p/${link.code}`);
    expect(res.status).toBe(404);
  });
});

describe("POST /p/:code", () => {
  it("opens the link's intent and sends the shopper to the gateway with a 303", async () => {
    const link = await issue();
    const res = await mount().request(`/p/${link.code}`, { method: "POST" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(gatewayUrl);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(calls.open).toEqual([
      { tenantId: T, link: { id: link.id, orderId: ORDER, amountMinor: 1250 } },
    ]);
    expect(calls.redirect).toEqual([{ intentId: "intent-1", returnUrl: link.url }]);
  });

  it("nothing left to pay (the payments facet refuses): the nothing-due page", async () => {
    const link = await issue();
    openError = new DomainError("CONFLICT", "order is not open for payment");
    const res = await mount().request(`/p/${link.code}`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Nothing to pay");
    expect(calls.redirect).toEqual([]);
  });

  it("gateway unavailable: 503, no redirect", async () => {
    const link = await issue();
    gatewayUrl = undefined;
    const res = await mount().request(`/p/${link.code}`, { method: "POST" });
    expect(res.status).toBe(503);
    expect(res.headers.get("location")).toBeNull();
  });

  it("an expired link cannot be opened", async () => {
    const expired = await issue({ expiresAt: clock.now() - 1 });
    const res = await mount().request(`/p/${expired.code}`, { method: "POST" });
    expect(res.status).toBe(404);
    expect(calls.open).toEqual([]);
  });

  it("an unexpected error propagates (no silent success)", async () => {
    const link = await issue();
    openError = new Error("boom");
    const app = mount();
    app.onError((_e, c) => c.text("err", 500));
    expect((await app.request(`/p/${link.code}`, { method: "POST" })).status).toBe(500);
  });
});
