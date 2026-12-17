import { createRoute } from "@hono/zod-openapi";
import { SubscriptionSummary, UsageSummary } from "@wise-biz/contracts";
import { authorize, requireTenant } from "@wise-biz/module-kit";

import type { EntitlementStore } from "./entitlement-store.ts";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv } from "@wise-biz/module-kit";
import type { Context, MiddlewareHandler } from "hono";

const view: MiddlewareHandler<AppEnv> = async (c, next) => {
  authorize(c, "billing:view");
  await next();
};

const subscription = createRoute({
  method: "get",
  path: "/v1/billing/subscription",
  tags: ["billing"],
  summary: "Current plan and subscription status",
  // authorize first: a caller without billing:view gets 404 and learns nothing.
  middleware: view,
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: SubscriptionSummary } },
    },
  },
});

const usage = createRoute({
  method: "get",
  path: "/v1/billing/usage",
  tags: ["billing"],
  summary: "This period's usage against plan quotas",
  middleware: view,
  responses: {
    200: { description: "OK", content: { "application/json": { schema: UsageSummary } } },
  },
});

export function mountRoutes(app: OpenAPIHono<AppEnv>, store: EntitlementStore): void {
  app.openapi(usage, async (c) =>
    c.json(await store.usage(requireTenant(c as Context<AppEnv>).tenantId), 200),
  );
  app.openapi(subscription, async (c) => {
    const { inputs } = await store.summary(requireTenant(c as Context<AppEnv>).tenantId);
    return c.json(
      {
        plan: { code: inputs.planCode, name: inputs.planName },
        status: inputs.status,
        trialEndsAt:
          inputs.trialEndsAt === null ? null : new Date(inputs.trialEndsAt).toISOString(),
        currentPeriodEnd:
          inputs.currentPeriodEnd === null ? null : new Date(inputs.currentPeriodEnd).toISOString(),
      },
      200,
    );
  });
}
