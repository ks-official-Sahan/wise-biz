import { OpenAPIHono } from "@hono/zod-openapi";
import { DomainError, toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { policyMiddleware, openEntitlements } from "@wise-biz/module-kit";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { mountAnalyticsRoutes } from "../src/analytics.ts";
import { STOREFRONT_PERMISSIONS } from "../src/index.ts";

import { BASE, appFor, clock, emptyPorts, ids, putSite, setup } from "./helpers.ts";

import type { Fixture } from "./helpers.ts";
import type { StorefrontPorts } from "../src/index.ts";
import type { AnalyticsStore, SiteAnalytics } from "@sahan-sac/analytics-kit";
import type { AppEnv } from "@wise-biz/module-kit";

const A = "0192f8c6-0000-7000-8000-0000000000a1";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15";
const BOT_UA = "Googlebot/2.1 (+http://www.google.com/bot.html)";
const HOST = `acme.${BASE}`;

const traffic = (visitors: number): SiteAnalytics => ({
  generatedAt: "2026-01-01T00:00:00.000Z",
  range: 30,
  days: [],
  totals: { views: 40, visitors, previousViews: 0, previousVisitors: 0 },
  live: 0,
  pages: [{ label: "/", value: 30 }],
  referrers: [],
  countries: [],
  devices: [],
  browsers: [],
  systems: [],
});

/** An in-memory store: records every call, answers `read` with `summary`. */
function fakeStore(summary: SiteAnalytics | null = null) {
  const record = vi.fn<AnalyticsStore["record"]>(() => Promise.resolve());
  const read = vi.fn<AnalyticsStore["read"]>(() => Promise.resolve(summary));
  const store: AnalyticsStore = {
    visitorId: () => Promise.resolve("visitor-1"),
    record,
    read,
  };
  return { store, record, read };
}

/** The storefront app with only the analytics routes mounted (same policy and error shape as helpers.appFor). */
function analyticsApp(
  pool: Fixture["pool"],
  opts: {
    tenantId?: string;
    role?: string;
    ports?: StorefrontPorts;
    analytics?: (tenantId: string) => AnalyticsStore;
    plan?: (key: string) => boolean;
  } = {},
): OpenAPIHono<AppEnv> {
  const matrix = matrixFromRows(createCatalog(STOREFRONT_PERMISSIONS), [
    { role: "owner", permission: "storefront:read" },
  ]);
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (r) => {
      if (!r.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    },
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "req-12345678");
    if (opts.tenantId !== undefined && opts.role !== undefined) {
      c.set("auth", {
        kind: "user",
        userId: uuidv7(),
        sessionId: "01900000-0000-7000-8000-0000000000aa",
        tenantId: opts.tenantId,
        roles: [opts.role],
        branchScope: "all",
        permissionsVersion: 1,
      });
    }
    await next();
  });
  app.use("*", policyMiddleware(matrix));
  app.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  const plan = opts.plan ?? (() => true);
  mountAnalyticsRoutes(
    app,
    {
      pool,
      clock,
      ids,
      entitlements: { ...openEntitlements, isEnabled: (_t, key) => Promise.resolve(plan(key)) },
    },
    opts.ports ?? emptyPorts,
    {
      baseDomain: BASE,
      ...(opts.analytics === undefined ? {} : { analytics: opts.analytics }),
    },
  );
  return app;
}

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
  const owner = appFor(fx.pool, { tenantId: A, role: "owner" });
  expect(
    (await putSite(owner, { subdomain: "acme", enabled: true, customDomain: null })).status,
  ).toBe(200);
});
afterAll(async () => {
  await fx.drop();
});

const collect = (app: OpenAPIHono<AppEnv>, host: string, headers: Record<string, string> = {}) =>
  app.request("/v1/storefront/public/collect", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-storefront-host": host,
      "user-agent": UA,
      "x-storefront-client-ip": "203.0.113.7",
      ...headers,
    },
    body: JSON.stringify({ p: "/products/tea" }),
  });

describe("public collect", () => {
  it("records the page view for a known store and answers 204 no-store", async () => {
    const { store, record } = fakeStore();
    const res = await collect(analyticsApp(fx.pool, { analytics: () => store }), HOST);
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("no-store");
    await vi.waitFor(() => {
      expect(record).toHaveBeenCalledTimes(1);
    });
    expect(record.mock.calls[0]?.[0]).toMatchObject({
      visitor: "visitor-1",
      path: "/products/tea",
    });
  });

  it("unknown host and no analytics both answer 204 and record nothing", async () => {
    const { store, record } = fakeStore();
    const unknown = await collect(
      analyticsApp(fx.pool, { analytics: () => store }),
      `nobody.${BASE}`,
    );
    expect(unknown.status).toBe(204);
    const none = await collect(analyticsApp(fx.pool), HOST);
    expect(none.status).toBe(204);
    await new Promise((done) => setTimeout(done, 5));
    expect(record).not.toHaveBeenCalled();
  });

  it("bot user agents answer 204 and record nothing", async () => {
    const { store, record } = fakeStore();
    const res = await collect(analyticsApp(fx.pool, { analytics: () => store }), HOST, {
      "user-agent": BOT_UA,
    });
    expect(res.status).toBe(204);
    await new Promise((done) => setTimeout(done, 5));
    expect(record).not.toHaveBeenCalled();
  });
});

describe("analytics read", () => {
  const dashboard = (app: OpenAPIHono<AppEnv>, query = "range=30") =>
    app.request(`/v1/storefront/analytics?${query}`);

  it("returns traffic, daily orders from the window start, and conversion", async () => {
    const { store, read } = fakeStore(traffic(20));
    const ordersByDay = vi.fn<StorefrontPorts["ordersByDay"]>(() =>
      Promise.resolve([
        { day: "2026-01-01", orders: 2 },
        { day: "2025-12-03", orders: 3 },
      ]),
    );
    const app = analyticsApp(fx.pool, {
      tenantId: A,
      role: "owner",
      ports: { ...emptyPorts, ordersByDay },
      analytics: () => store,
    });
    const res = await dashboard(app);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      traffic: traffic(20),
      orders: [
        { day: "2026-01-01", orders: 2 },
        { day: "2025-12-03", orders: 3 },
      ],
      totals: { orders: 5, conversionRate: 0.25 },
    });
    expect(read).toHaveBeenCalledWith(30, clock.now());
    // 30 UTC days ending today: the first is 29 days before 2026-01-01.
    expect(ordersByDay).toHaveBeenCalledWith(expect.anything(), A, "2025-12-03");
  });

  it("conversion is null with no visitors, and traffic is null without analytics", async () => {
    const none = fakeStore(traffic(0));
    const zero = await dashboard(
      analyticsApp(fx.pool, { tenantId: A, role: "owner", analytics: () => none.store }),
    );
    expect(await zero.json()).toMatchObject({ totals: { conversionRate: null } });

    const absent = await dashboard(analyticsApp(fx.pool, { tenantId: A, role: "owner" }));
    expect(absent.status).toBe(200);
    expect(await absent.json()).toEqual({
      traffic: null,
      orders: [],
      totals: { orders: 0, conversionRate: null },
    });
  });

  it("a caller without storefront:read gets 404, not 403", async () => {
    const { store, read } = fakeStore(traffic(1));
    const res = await dashboard(
      analyticsApp(fx.pool, { tenantId: A, role: "cashier", analytics: () => store }),
    );
    expect(res.status).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("plan gate (analytics.advanced)", () => {
  it("the staff dashboard is 402 ENTITLEMENT_REQUIRED without the plan key; on works", async () => {
    const { store } = fakeStore(traffic(1));
    const off = analyticsApp(fx.pool, {
      tenantId: A,
      role: "owner",
      analytics: () => store,
      plan: (key) => key !== "analytics.advanced",
    });
    const denied = await off.request("/v1/storefront/analytics?range=30");
    expect(denied.status).toBe(402);
    expect(((await denied.json()) as { code: string }).code).toBe("ENTITLEMENT_REQUIRED");
    const on = analyticsApp(fx.pool, { tenantId: A, role: "owner", analytics: () => store });
    expect((await on.request("/v1/storefront/analytics?range=30")).status).toBe(200);
  });
});
