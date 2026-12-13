import { createRoute, z } from "@hono/zod-openapi";
import { withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import {
  IDEMPOTENCY_HEADER,
  REPLAYED_HEADER,
  asRouteResponse,
  authorize,
  requireTenant,
  requireTerminal,
  runCommand,
} from "@wise-biz/module-kit";
import { WebhookSignatureError } from "@wise-biz/payments-adapters/gateway";

import {
  attachGateway,
  cancelIntentCommand,
  cancelTarget,
  createIntentCommand,
  getIntent,
  listIntents,
  manualRefundCommand,
  toCtx,
} from "./application/intents.ts";
import { createLinkCommand, listLinks, revokeLinkCommand } from "./application/links.ts";
import { listIssues, reconciliationDay, resolveIssueCommand } from "./application/recon-api.ts";
import {
  cancelTerminalIntent,
  createTerminalIntent,
  deviceCtx,
  terminalCancelTarget,
  terminalIntent,
} from "./application/terminal.ts";
import { applyGatewayEvent } from "./application/webhook.ts";
import {
  CreateIntentSchema,
  CreateLinkSchema,
  DayParam,
  EmptyBody,
  IdParam,
  IntentListQuery,
  IntentPageSchema,
  IntentSchema,
  IssueListQuery,
  IssuePageSchema,
  IssueSchema,
  LinkListQuery,
  LinkListSchema,
  LinkSchema,
  LinkViewSchema,
  ProviderParam,
  ReconDaySchema,
  ResolveBodySchema,
  RefundBodySchema,
  RefundSchema,
  TerminalIntentSchema,
} from "./schemas.ts";

import type { PaymentsDeps } from "./port.ts";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { Context, MiddlewareHandler } from "hono";

const needs =
  (permission: "payments:read" | "payments:write" | "payments:refund"): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    authorize(c, permission);
    await next();
  };

/** A signed request from an active terminal (a user session has no device: 401). */
const terminal: MiddlewareHandler<AppEnv> = async (c, next) => {
  requireTerminal(c);
  await next();
};

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema } },
});

const routes = {
  create: createRoute({
    method: "post",
    path: "/v1/payments/intents",
    tags: ["payments"],
    summary: "Create a payment intent (hosted card page or QR); Idempotency-Key required",
    middleware: [needs("payments:write")] as const,
    request: {
      body: { required: true, content: { "application/json": { schema: CreateIntentSchema } } },
    },
    responses: { 201: json(IntentSchema, "Intent") },
  }),
  get: createRoute({
    method: "get",
    path: "/v1/payments/intents/{id}",
    tags: ["payments"],
    summary: "One payment intent",
    middleware: [needs("payments:read")] as const,
    request: { params: IdParam },
    responses: { 200: json(IntentSchema, "Intent") },
  }),
  list: createRoute({
    method: "get",
    path: "/v1/payments/intents",
    tags: ["payments"],
    summary: "Payment intents, keyset page by id",
    middleware: [needs("payments:read")] as const,
    request: { query: IntentListQuery },
    responses: { 200: json(IntentPageSchema, "Page") },
  }),
  cancel: createRoute({
    method: "post",
    path: "/v1/payments/intents/{id}/cancel",
    tags: ["payments"],
    summary: "Cancel an open intent; Idempotency-Key required",
    middleware: [needs("payments:write")] as const,
    request: { params: IdParam },
    responses: { 200: json(IntentSchema, "Canceled intent") },
  }),
  refund: createRoute({
    method: "post",
    path: "/v1/payments/intents/{id}/refunds",
    tags: ["payments"],
    summary: "Queue a manual refund of an intent without an order; Idempotency-Key required",
    middleware: [needs("payments:refund")] as const,
    request: {
      params: IdParam,
      body: { required: true, content: { "application/json": { schema: RefundBodySchema } } },
    },
    responses: { 201: json(RefundSchema, "Queued refund") },
  }),
  reconDay: createRoute({
    method: "get",
    path: "/v1/payments/reconciliation/days/{day}",
    tags: ["payments"],
    summary: "Settlement reconciliation for intents captured on a UTC day, per currency",
    middleware: [needs("payments:read")] as const,
    request: { params: DayParam },
    responses: { 200: json(ReconDaySchema, "Day report") },
  }),
  issues: createRoute({
    method: "get",
    path: "/v1/payments/reconciliation/issues",
    tags: ["payments"],
    summary: "Reconciliation issues, keyset page by id",
    middleware: [needs("payments:read")] as const,
    request: { query: IssueListQuery },
    responses: { 200: json(IssuePageSchema, "Page") },
  }),
  resolveIssue: createRoute({
    method: "post",
    path: "/v1/payments/reconciliation/issues/{id}/resolve",
    tags: ["payments"],
    summary: "Resolve an open reconciliation issue with a note; Idempotency-Key required",
    middleware: [needs("payments:refund")] as const,
    request: {
      params: IdParam,
      body: { required: true, content: { "application/json": { schema: ResolveBodySchema } } },
    },
    responses: { 200: json(IssueSchema, "Resolved issue") },
  }),
  createLink: createRoute({
    method: "post",
    path: "/v1/payments/links",
    tags: ["payments"],
    summary: "Share a pay link for an order's balance or part of it; Idempotency-Key required",
    middleware: [needs("payments:write")] as const,
    request: {
      body: { required: true, content: { "application/json": { schema: CreateLinkSchema } } },
    },
    responses: { 201: json(LinkSchema, "Pay link") },
  }),
  listLinks: createRoute({
    method: "get",
    path: "/v1/payments/links",
    tags: ["payments"],
    summary: "An order's pay links, newest first (codes are never listed)",
    middleware: [needs("payments:read")] as const,
    request: { query: LinkListQuery },
    responses: { 200: json(LinkListSchema, "Links") },
  }),
  revokeLink: createRoute({
    method: "post",
    path: "/v1/payments/links/{id}/revoke",
    tags: ["payments"],
    summary: "Revoke a pay link; its page stops working; Idempotency-Key required",
    middleware: [needs("payments:write")] as const,
    request: { params: IdParam },
    responses: { 200: json(LinkViewSchema, "Revoked link") },
  }),
  terminalCreate: createRoute({
    method: "post",
    path: "/v1/payments/terminal/intents",
    tags: ["payments"],
    summary:
      "Open a QR payment for a POS tender under the terminal's own id (a retry with the same id replays)",
    middleware: terminal,
    request: {
      body: { required: true, content: { "application/json": { schema: TerminalIntentSchema } } },
    },
    responses: {
      201: json(IntentSchema, "Intent"),
      200: json(IntentSchema, "Replayed intent"),
    },
  }),
  terminalGet: createRoute({
    method: "get",
    path: "/v1/payments/terminal/intents/{id}",
    tags: ["payments"],
    summary: "Poll the terminal's QR payment",
    middleware: terminal,
    request: { params: IdParam },
    responses: { 200: json(IntentSchema, "Intent") },
  }),
  terminalCancel: createRoute({
    method: "post",
    path: "/v1/payments/terminal/intents/{id}/cancel",
    tags: ["payments"],
    summary:
      "Cancel the terminal's QR payment if still open; answers the current state (a capture that won stays)",
    middleware: terminal,
    request: { params: IdParam },
    responses: { 200: json(IntentSchema, "Intent") },
  }),
  webhook: createRoute({
    method: "post",
    path: "/v1/payments/webhooks/{provider}",
    tags: ["payments"],
    summary: "Gateway webhook (public; the signature over the raw body is the credential)",
    request: { params: ProviderParam },
    responses: {
      200: json(z.object({ ok: z.literal(true) }), "Accepted (also for duplicates)"),
      400: json(z.object({ error: z.string() }), "Rejected"),
      503: json(z.object({ error: z.string() }), "Unknown reference yet; redeliver later"),
    },
  }),
};

const defaultLog = {
  error: (obj: object, msg?: string) =>
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`),
  info: (obj: object, msg?: string) =>
    process.stderr.write(`${JSON.stringify({ level: "info", msg, ...obj })}\n`),
};

export function mountPaymentsRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  pay: PaymentsDeps,
): void {
  const reading = <T>(
    c: Context<AppEnv>,
    fn: (tx: Parameters<Parameters<typeof withTenantTx>[2]>[0], tenantId: string) => Promise<T>,
  ) => {
    const t = requireTenant(c);
    return withTenantTx(deps.pool, t, (tx) => fn(tx, t.tenantId));
  };
  const log = defaultLog;

  // Dev only: apps/api passes `sandbox` only when PAYMENTS_SIMULATOR_SECRET is set (ADR 0032). No session, no tenant.
  const sandbox = pay.sandbox;
  const hostedPage = pay.hostedPage;
  // Before the sandbox catch-all: the shopper's browser has no HMAC. The webhook goes through the real route in-process.
  if (hostedPage !== undefined)
    app.on(["GET", "POST"], "/v1/payments/sim/pay/:ref", (c) =>
      hostedPage(c.req.raw, async (w) => {
        const res = await app.request(`/v1/payments/webhooks/${pay.gateway?.provider ?? ""}`, {
          method: "POST",
          headers: w.headers,
          body: w.body,
        });
        return res.ok;
      }),
    );
  if (sandbox !== undefined) app.all("/v1/payments/sim/*", (c) => sandbox(c.req.raw));

  /** After a command committed: attach at the gateway and answer with the fresh view (also on an idempotent replay). */
  const withFreshView = async (c: Context<AppEnv>, res: Response): Promise<Response> => {
    const { id } = (await res.clone().json()) as { id: string };
    const t = requireTenant(c);
    const userId = t.userId ?? "";
    const view = await attachGateway(
      deps.pool,
      pay,
      {
        ...toCtx({
          tenant: t,
          userId,
          requestId: t.requestId,
          now: new Date(deps.clock.now()),
          ids: deps.ids,
        }),
      },
      id,
      log,
    );
    if (view === undefined) throw new DomainError("NOT_FOUND", "Not found");
    const replayed = res.headers.get(REPLAYED_HEADER);
    return c.json(
      view,
      res.status as 201,
      replayed === null ? {} : { [REPLAYED_HEADER]: replayed },
    );
  };

  app.openapi(routes.create, async (c) =>
    asRouteResponse(
      await withFreshView(
        c,
        await runCommand(c, deps, {
          permission: "payments:write",
          input: CreateIntentSchema,
          handler: (tx, b, ctx) => createIntentCommand(tx, ctx, b, pay),
        }),
      ),
    ),
  );

  app.openapi(routes.get, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await reading(c, (tx, t) => getIntent(tx, t, id)), 200);
  });
  app.openapi(routes.list, async (c) => {
    const q = c.req.valid("query");
    return c.json(await reading(c, (tx, t) => listIntents(tx, t, q)), 200);
  });

  app.openapi(routes.cancel, async (c) => {
    const { id } = c.req.valid("param");
    // The gateway call runs before (and outside) the command's tx. Authorize and require the key first, so a stranger
    // or a keyless call never reaches the gateway.
    authorize(c, "payments:write");
    if (c.req.header(IDEMPOTENCY_HEADER) === undefined)
      throw new DomainError("VALIDATION_FAILED", `${IDEMPOTENCY_HEADER} header is required`);
    const t = requireTenant(c);
    if (pay.gateway !== undefined) {
      const ref = await withTenantTx(deps.pool, t, (tx) => cancelTarget(tx, t.tenantId, id));
      if (ref !== undefined) await pay.gateway.cancel(ref);
    }
    return runCommand(c, deps, {
      permission: "payments:write",
      input: EmptyBody,
      handler: (tx, _b, ctx) => cancelIntentCommand(tx, ctx, id),
    }).then(asRouteResponse);
  });

  app.openapi(routes.refund, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      permission: "payments:refund",
      input: RefundBodySchema,
      handler: (tx, b, ctx) => manualRefundCommand(tx, ctx, id, b, pay),
    }).then(asRouteResponse);
  });

  app.openapi(routes.reconDay, async (c) => {
    const { day } = c.req.valid("param");
    return c.json(await reading(c, (tx, t) => reconciliationDay(tx, t, day)), 200);
  });
  app.openapi(routes.issues, async (c) => {
    const q = c.req.valid("query");
    return c.json(await reading(c, (tx, t) => listIssues(tx, t, q)), 200);
  });
  app.openapi(routes.resolveIssue, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      permission: "payments:refund",
      input: ResolveBodySchema,
      handler: (tx, b, ctx) => resolveIssueCommand(tx, ctx, id, b),
    }).then(asRouteResponse);
  });

  app.openapi(routes.createLink, (c) =>
    runCommand(c, deps, {
      permission: "payments:write",
      input: CreateLinkSchema,
      handler: (tx, b, ctx) => createLinkCommand(tx, ctx, b, pay),
    }).then(asRouteResponse),
  );

  app.openapi(routes.listLinks, async (c) => {
    const { orderId } = c.req.valid("query");
    const now = new Date(deps.clock.now());
    return c.json(await reading(c, (tx, t) => listLinks(tx, t, orderId, pay, now)), 200);
  });
  app.openapi(routes.revokeLink, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      permission: "payments:write",
      input: EmptyBody,
      handler: (tx, _b, ctx) => revokeLinkCommand(tx, ctx, id, pay),
    }).then(asRouteResponse);
  });

  const terminalCtx = (c: Context<AppEnv>) => {
    const d = requireTerminal(c);
    return {
      tenantId: d.tenantId,
      terminalId: d.deviceId,
      requestId: c.get("requestId"),
      now: new Date(deps.clock.now()),
      ids: deps.ids,
    };
  };
  const terminalTx = <T>(
    t: { tenantId: string; requestId: string },
    fn: (tx: Parameters<Parameters<typeof withTenantTx>[2]>[0]) => Promise<T>,
  ) => withTenantTx(deps.pool, { tenantId: t.tenantId, requestId: t.requestId }, fn);

  // The terminal's id is the idempotency key: no header, a retry with the same body replays.
  app.openapi(routes.terminalCreate, async (c) => {
    const t = terminalCtx(c);
    const b = c.req.valid("json");
    const { created } = await terminalTx(t, (tx) => createTerminalIntent(tx, t, b, pay));
    const view = await attachGateway(deps.pool, pay, deviceCtx(t), b.id, log);
    if (view === undefined) throw new DomainError("NOT_FOUND", "Not found");
    return created ? c.json(view, 201) : c.json(view, 200);
  });
  app.openapi(routes.terminalGet, async (c) => {
    const t = terminalCtx(c);
    const { id } = c.req.valid("param");
    return c.json(await terminalTx(t, (tx) => terminalIntent(tx, t, id)), 200);
  });
  app.openapi(routes.terminalCancel, async (c) => {
    const t = terminalCtx(c);
    const { id } = c.req.valid("param");
    // Gateway first, outside any tx: a payment closed there cannot capture after we mark it canceled.
    const ref = await terminalTx(t, (tx) => terminalCancelTarget(tx, t, id));
    if (ref !== undefined && pay.gateway !== undefined) await pay.gateway.cancel(ref);
    return c.json(await terminalTx(t, (tx) => cancelTerminalIntent(tx, t, id)), 200);
  });

  // Public: no session, no tenant header. The raw bytes are verified BEFORE any parse (api-conventions, ADR 0032).
  app.openapi(routes.webhook, async (c) => {
    const gw = pay.gateway;
    const { provider } = c.req.valid("param");
    if (gw?.provider !== provider)
      return c.json(
        { type: "about:blank", title: "Not found", status: 404, code: "NOT_FOUND" },
        404,
      ) as never;
    const raw = new Uint8Array(await c.req.arrayBuffer());
    const now = new Date(deps.clock.now());
    let ev;
    try {
      ev = await gw.parseWebhook(raw, (name) => c.req.header(name), now);
    } catch (err) {
      if (err instanceof WebhookSignatureError) {
        log.info({ provider }, "payments webhook: rejected");
        return c.json({ error: "webhook rejected" }, 400);
      }
      throw err;
    }
    const known = await applyGatewayEvent(
      {
        pool: deps.pool,
        deps: pay,
        provider,
        requestId: c.get("requestId"),
        now,
        ids: deps.ids,
        log,
      },
      ev,
    );
    if (!known) return c.json({ error: "unknown reference" }, 503, { "retry-after": "30" });
    return c.json({ ok: true as const }, 200);
  });
}
