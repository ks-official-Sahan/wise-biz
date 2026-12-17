import { isIP } from "node:net";

import { createRoute, z } from "@hono/zod-openapi";
import { createCollectHandler, utcDay } from "@sahan-sac/analytics-kit";
import { withTenantTx } from "@wise-biz/db";
import { authorize, requireEntitlement, requireTenant } from "@wise-biz/module-kit";

import { createHostResolver, parseHost } from "./host.ts";

import type { HostResolver } from "./host.ts";
import type { StorefrontPorts } from "./ports.ts";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AnalyticsRange, AnalyticsStore, SiteAnalytics } from "@sahan-sac/analytics-kit";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { Context } from "hono";

/** Same header as http.ts HOST_HEADER (the storefront app forwards the shopper's host). */
const HOST_HEADER = "x-storefront-host";
/** The storefront app forwards the shopper's IP here; trusted only as far as the app is. */
const CLIENT_IP_HEADER = "x-storefront-client-ip";
const NO_STORE = { "Cache-Control": "no-store" };

/** One store per tenant (its Redis keys are prefixed with the tenant id). */
export type TenantAnalytics = (tenantId: string) => AnalyticsStore;

const clientIpOf = (req: Request): string => {
  const ip = req.headers.get(CLIENT_IP_HEADER)?.trim() ?? "";
  return isIP(ip) === 0 ? "unknown" : ip;
};

const Ranked = z.object({ label: z.string(), value: z.number() });
const AnalyticsQuery = z.object({ range: z.enum(["7", "30", "90"]).default("7") });
const SiteAnalyticsSchema = z.object({
  generatedAt: z.string(),
  range: z.union([z.literal(7), z.literal(30), z.literal(90)]),
  days: z.array(z.object({ day: z.string(), views: z.number(), visitors: z.number() })),
  totals: z.object({
    views: z.number(),
    visitors: z.number(),
    previousViews: z.number(),
    previousVisitors: z.number(),
  }),
  live: z.number(),
  pages: z.array(Ranked),
  referrers: z.array(Ranked),
  countries: z.array(Ranked),
  devices: z.array(Ranked),
  browsers: z.array(Ranked),
  systems: z.array(Ranked),
});
const AnalyticsSchema = z.object({
  traffic: SiteAnalyticsSchema.nullable(),
  orders: z.array(z.object({ day: z.string(), orders: z.number() })),
  totals: z.object({ orders: z.number(), conversionRate: z.number().nullable() }),
});

const analyticsRoute = createRoute({
  method: "get",
  path: "/v1/storefront/analytics",
  tags: ["storefront"],
  summary: "Storefront traffic and orders for the last 7, 30 or 90 UTC days",
  request: { query: AnalyticsQuery },
  responses: {
    200: { description: "Analytics", content: { "application/json": { schema: AnalyticsSchema } } },
  },
});

/**
 * Storefront traffic (analytics-kit on Redis) and orders (the orders port), for the staff dashboard (P2-07d).
 * Days are UTC. shortcut: UTC days, move to the store's timezone when the dashboard needs local days.
 */
export function mountAnalyticsRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  ports: StorefrontPorts,
  opts: {
    baseDomain: string;
    resolver?: HostResolver | undefined;
    analytics?: TenantAnalytics | undefined;
  },
): void {
  // Plan gate (analytics.advanced): the staff traffic dashboard is a plan feature.
  app.use("/v1/storefront/analytics", async (c, next) => {
    await requireEntitlement(c as Context<AppEnv>, deps, "analytics.advanced");
    await next();
  });
  const resolver = opts.resolver ?? createHostResolver(deps.pool, deps.clock);

  /** Anonymous page-view beacon: always 204, and nothing is recorded unless the host is a live store. */
  app.post("/v1/storefront/public/collect", async (c) => {
    const key = parseHost(c.req.header(HOST_HEADER), opts.baseDomain);
    const tenantId =
      key === undefined ? undefined : await resolver.resolve(key).catch(() => undefined);
    const store = tenantId === undefined ? undefined : opts.analytics?.(tenantId);
    if (key === undefined || store === undefined) return c.body(null, 204, NO_STORE);
    const host = key.domain ?? `${key.subdomain}.${opts.baseDomain}`;
    return createCollectHandler({
      store,
      clientIp: clientIpOf,
      siteHosts: [host],
    })(c.req.raw);
  });

  app.openapi(analyticsRoute, async (c) => {
    authorize(c, "storefront:read");
    const tenant = requireTenant(c);
    const range = Number(c.req.valid("query").range) as AnalyticsRange;
    const now = deps.clock.now();
    const store = opts.analytics?.(tenant.tenantId);
    const [traffic, orders] = await Promise.all([
      // Redis trouble hides the traffic panel; it never fails the dashboard.
      store === undefined
        ? Promise.resolve<SiteAnalytics | null>(null)
        : store.read(range, now).catch(() => null),
      // Window = `range` UTC days ending today, so its first day is 29 days before today for 30.
      withTenantTx(deps.pool, tenant, (tx) =>
        ports.ordersByDay(tx, tenant.tenantId, utcDay(now, range - 1)),
      ),
    ]);
    const count = orders.reduce((sum, d) => sum + d.orders, 0);
    const visitors = traffic?.totals.visitors ?? 0;
    const conversionRate = visitors > 0 ? Math.round((count / visitors) * 1e4) / 1e4 : null;
    c.header("Cache-Control", NO_STORE["Cache-Control"]);
    return c.json(
      {
        traffic,
        orders: orders.map((d) => ({ day: d.day, orders: d.orders })),
        totals: { orders: count, conversionRate },
      },
      200,
    );
  });
}
