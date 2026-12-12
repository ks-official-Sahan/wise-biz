import { createRoute, z } from "@hono/zod-openapi";
import { withTenantTx } from "@wise-biz/db";
import {
  asRouteResponse,
  authorize,
  permits,
  requireTenant,
  requireTerminal,
  runCommand,
} from "@wise-biz/module-kit";

import { listMessages } from "./application/messages.ts";
import {
  advanceOrderCommand,
  cancelOrderCommand,
  completeOrderCommand,
  confirmOrderCommand,
  createOrderCommand,
  getOrder,
  listOrders,
  recordPaymentCommand,
} from "./application/orders.ts";
import {
  convertQuoteCommand,
  createQuoteCommand,
  getQuote,
  listQuotes,
  moveQuoteCommand,
  patchQuoteCommand,
} from "./application/quotes.ts";
import { getSettings, putSettingsCommand } from "./application/settings.ts";
import { parseIfMatch } from "./application/shared.ts";
import { terminalQueue, terminalQuoteByNo } from "./application/terminal.ts";
import { renderQuotePdf } from "./pdf.ts";
import {
  AdvanceSchema,
  CompleteSchema,
  ConvertQuoteSchema,
  CreateOrderSchema,
  CreateQuoteSchema,
  EmptyBody,
  IdParam,
  MessagePageSchema,
  OrderListQuery,
  OrderPageSchema,
  OrderSchema,
  PatchQuoteSchema,
  PaymentSchema,
  QuoteListQuery,
  QuoteNoParam,
  QuotePageSchema,
  QuoteSchema,
  SettingsInputSchema,
  SettingsSchema,
  TerminalQueueSchema,
  TerminalQuoteSchema,
} from "./schemas.ts";

import type { OrdersDeps } from "./port.ts";
import type { OpenAPIHono, RouteConfig } from "@hono/zod-openapi";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { Permission } from "@wise-biz/policy";
import type { MiddlewareHandler } from "hono";
import type { ZodType } from "zod";

/** authorize runs as route middleware, BEFORE validation: an unauthorised caller gets 404 and learns nothing. */
const needs =
  (permission: Permission): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    authorize(c, permission);
    await next();
  };
const read = needs("orders:read");
const write = needs("orders:write");
const fulfil = needs("orders:fulfil");
/** A signed request from an active terminal, before validation (a user session has no device: 401). */
const terminal: MiddlewareHandler<AppEnv> = async (c, next) => {
  requireTerminal(c);
  await next();
};

const json = <T>(schema: T) => ({ content: { "application/json": { schema } } });
const body = <T>(schema: T) => ({ body: { required: true, ...json(schema) } });
const params = { params: IdParam };
const ok = <T>(schema: T) => ({ 200: { description: "OK", ...json(schema) } });
const created = <T>(schema: T) => ({ 201: { description: "Created", ...json(schema) } });
const tags = ["orders"];
const base = "/v1/orders";

const act = <S extends ZodType, R extends RouteConfig["responses"]>(
  path: string,
  summary: string,
  middleware: MiddlewareHandler<AppEnv>,
  schema: S,
  responses: R,
) =>
  createRoute({
    method: "post",
    path: `${base}${path}`,
    tags,
    summary,
    middleware,
    request: { ...params, ...body(schema) },
    responses,
  });

const routes = {
  terminalQueue: createRoute({
    method: "get",
    path: `${base}/terminal/queue`,
    tags,
    summary:
      "The signed terminal's branch: open orders (confirmed, picking, packed, ready) with lines",
    middleware: terminal,
    request: {},
    responses: ok(TerminalQueueSchema),
  }),
  terminalQuote: createRoute({
    method: "get",
    path: `${base}/terminal/quotes/by-no/{no}`,
    tags,
    summary:
      "A sent or accepted, unexpired quote of the signed terminal's branch by number, with frozen lines",
    middleware: terminal,
    request: { params: QuoteNoParam },
    responses: { ...ok(TerminalQuoteSchema), 404: { description: "Not found" } },
  }),
  listQuotes: createRoute({
    method: "get",
    path: `${base}/quotes`,
    tags,
    summary: "Quotes, newest first, keyset-paged",
    middleware: read,
    request: { query: QuoteListQuery },
    responses: ok(QuotePageSchema),
  }),
  createQuote: createRoute({
    method: "post",
    path: `${base}/quotes`,
    tags,
    summary: "Create a draft quote; prices are frozen now",
    middleware: write,
    request: body(CreateQuoteSchema),
    responses: created(QuoteSchema),
  }),
  getQuote: createRoute({
    method: "get",
    path: `${base}/quotes/{id}`,
    tags,
    summary: "One quote with its lines",
    middleware: read,
    request: params,
    responses: ok(QuoteSchema),
  }),
  quoteMessages: createRoute({
    method: "get",
    path: `${base}/quotes/{id}/messages`,
    tags,
    summary: "Customer messages queued for a quote, oldest first, with send status",
    middleware: read,
    request: params,
    responses: ok(MessagePageSchema),
  }),
  quotePdf: createRoute({
    method: "get",
    path: `${base}/quotes/{id}/pdf`,
    tags,
    summary: "The quote as a printable PDF (letterhead, lines, totals)",
    middleware: read,
    request: params,
    responses: {
      200: { description: "PDF", content: { "application/pdf": { schema: z.string() } } },
    },
  }),
  patchQuote: createRoute({
    method: "patch",
    path: `${base}/quotes/{id}`,
    tags,
    summary: "Edit a draft's lines and notes (re-prices). If-Match: current version",
    middleware: write,
    request: { ...params, ...body(PatchQuoteSchema) },
    responses: ok(QuoteSchema),
  }),
  sendQuote: createRoute({
    method: "post",
    path: `${base}/quotes/{id}/send`,
    tags,
    summary: "Send a draft quote",
    middleware: write,
    request: { ...params, ...body(EmptyBody) },
    responses: ok(QuoteSchema),
  }),
  acceptQuote: act(
    "/quotes/{id}/accept",
    "Mark a sent quote accepted",
    write,
    EmptyBody,
    ok(QuoteSchema),
  ),
  cancelQuote: act(
    "/quotes/{id}/cancel",
    "Cancel an open quote",
    write,
    EmptyBody,
    ok(QuoteSchema),
  ),
  convertQuote: act(
    "/quotes/{id}/convert",
    "Turn a sent or accepted quote into an order at its frozen prices",
    write,
    ConvertQuoteSchema,
    created(OrderSchema),
  ),
  listOrders: createRoute({
    method: "get",
    path: `${base}/orders`,
    tags,
    summary: "Orders, newest first, by status and channel",
    middleware: read,
    request: { query: OrderListQuery },
    responses: ok(OrderPageSchema),
  }),
  createOrder: createRoute({
    method: "post",
    path: `${base}/orders`,
    tags,
    summary: "Create an order; a layaway also takes its deposit and holds stock",
    middleware: write,
    request: body(CreateOrderSchema),
    responses: created(OrderSchema),
  }),
  getOrder: createRoute({
    method: "get",
    path: `${base}/orders/{id}`,
    tags,
    summary: "One order with lines, payments and schedule",
    middleware: read,
    request: params,
    responses: ok(OrderSchema),
  }),
  orderMessages: createRoute({
    method: "get",
    path: `${base}/orders/{id}/messages`,
    tags,
    summary: "Customer messages queued for an order, oldest first, with send status",
    middleware: read,
    request: params,
    responses: ok(MessagePageSchema),
  }),
  confirmOrder: act(
    "/orders/{id}/confirm",
    "Confirm: reserves stock (409 when short)",
    write,
    EmptyBody,
    ok(OrderSchema),
  ),
  advanceOrder: act(
    "/orders/{id}/advance",
    "Move to picking, packed or ready",
    fulfil,
    AdvanceSchema,
    ok(OrderSchema),
  ),
  completeOrder: act(
    "/orders/{id}/complete",
    "Complete a paid, ready order: stock goes out",
    fulfil,
    CompleteSchema,
    ok(OrderSchema),
  ),
  cancelOrder: act(
    "/orders/{id}/cancel",
    "Cancel: releases stock and refunds (needs orders:refund when money is returned)",
    write,
    EmptyBody,
    ok(OrderSchema),
  ),
  recordPayment: act(
    "/orders/{id}/payments",
    "Record a payment (never above the amount owed)",
    write,
    PaymentSchema,
    created(OrderSchema),
  ),
  getSettings: createRoute({
    method: "get",
    path: `${base}/settings`,
    tags,
    summary: "Order settings (defaults until saved)",
    middleware: read,
    responses: ok(SettingsSchema),
  }),
  putSettings: createRoute({
    method: "put",
    path: `${base}/settings`,
    tags,
    summary: "Replace order settings. If-Match: current version (0 before the first save)",
    middleware: write,
    request: body(SettingsInputSchema),
    responses: ok(SettingsSchema),
  }),
};

export function mountRoutes(app: OpenAPIHono<AppEnv>, deps: ModuleDeps, ports: OrdersDeps): void {
  const reading = <T>(
    c: Parameters<typeof requireTenant>[0],
    fn: (
      tx: Parameters<Parameters<typeof withTenantTx>[2]>[0],
      tenantId: string,
      now: Date,
    ) => Promise<T>,
  ) => {
    const tenant = requireTenant(c);
    return withTenantTx(deps.pool, tenant, (tx) =>
      fn(tx, tenant.tenantId, new Date(deps.clock.now())),
    );
  };

  // Signed terminal reads: the device's tenant and branch scope every query; another branch is simply not found.
  app.openapi(routes.terminalQueue, async (c) => {
    const d = requireTerminal(c);
    const tenantId = d.tenantId;
    const items = await withTenantTx(deps.pool, { tenantId, requestId: c.get("requestId") }, (tx) =>
      terminalQueue(tx, tenantId, d.branchId, ports.docs),
    );
    return c.json(items, 200);
  });
  app.openapi(routes.terminalQuote, async (c) => {
    const d = requireTerminal(c);
    const { no } = c.req.valid("param");
    const tenantId = d.tenantId;
    const q = await withTenantTx(deps.pool, { tenantId, requestId: c.get("requestId") }, (tx) =>
      terminalQuoteByNo(tx, tenantId, d.branchId, no, new Date(deps.clock.now()), ports.docs),
    );
    return c.json(q, 200);
  });
  app.openapi(routes.listQuotes, async (c) => {
    const q = c.req.valid("query");
    return c.json(await reading(c, (tx, t, now) => listQuotes(tx, t, q, now)), 200);
  });
  app.openapi(routes.getQuote, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await reading(c, (tx, t, now) => getQuote(tx, t, id, now)), 200);
  });
  app.openapi(routes.quotePdf, async (c) => {
    const { id } = c.req.valid("param");
    const { pdf, ref } = await reading(c, async (tx, t, now) => {
      const q = await getQuote(tx, t, id, now);
      const [head, names] = await Promise.all([
        ports.docs.letterhead(tx, t, q.branchId),
        ports.docs.variantNames(
          tx,
          t,
          q.lines.map((l) => l.variantId),
        ),
      ]);
      const bytes = renderQuotePdf({
        businessName: head.businessName,
        branchName: head.branchName ?? "",
        quoteNo: q.quoteNo,
        issuedOn: q.createdAt.slice(0, 10),
        validUntil: q.validUntil,
        currency: q.currency,
        lines: q.lines.map((l) => ({
          name: names.get(l.variantId) ?? l.variantId,
          qty: l.qty,
          unitPriceMinor: l.unitPriceMinor,
          totalMinor: l.totalMinor,
        })),
        discountMinor: q.discountMinor,
        taxMinor: q.taxMinor,
        totalMinor: q.totalMinor,
        notes: q.notes,
      });
      return { pdf: bytes, ref: q.quoteRef };
    });
    return asRouteResponse(
      c.body(pdf, 200, {
        "content-type": "application/pdf",
        "content-disposition": `inline; filename="${ref}.pdf"`,
        "cache-control": "no-store",
      }),
    );
  });
  app.openapi(routes.listOrders, async (c) => {
    const q = c.req.valid("query");
    return c.json(await reading(c, (tx, t) => listOrders(tx, t, q)), 200);
  });
  app.openapi(routes.getOrder, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await reading(c, (tx, t) => getOrder(tx, t, id)), 200);
  });
  app.openapi(routes.orderMessages, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await reading(c, (tx, t) => listMessages(tx, t, "order", id)), 200);
  });
  app.openapi(routes.quoteMessages, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await reading(c, (tx, t) => listMessages(tx, t, "quote", id)), 200);
  });
  app.openapi(routes.getSettings, async (c) =>
    c.json(await reading(c, (tx, t) => getSettings(tx, t)), 200),
  );

  app.openapi(routes.createQuote, (c) =>
    runCommand(c, deps, {
      permission: "orders:write",
      input: CreateQuoteSchema,
      handler: (tx, b, ctx) => createQuoteCommand(tx, ctx, b, ports),
    }).then(asRouteResponse),
  );
  app.openapi(routes.patchQuote, (c) => {
    const { id } = c.req.valid("param");
    const ifMatch = c.req.header("if-match");
    return runCommand(c, deps, {
      permission: "orders:write",
      input: PatchQuoteSchema,
      handler: (tx, b, ctx) => patchQuoteCommand(tx, ctx, id, parseIfMatch(ifMatch), b, ports),
    }).then(asRouteResponse);
  });
  for (const [route, move] of [
    [routes.sendQuote, "send"],
    [routes.acceptQuote, "accept"],
    [routes.cancelQuote, "cancel"],
  ] as const) {
    app.openapi(route, (c) => {
      const { id } = c.req.valid("param");
      return runCommand(c, deps, {
        permission: "orders:write",
        input: EmptyBody,
        handler: (tx, _b, ctx) => moveQuoteCommand(tx, ctx, id, move, ports),
      }).then(asRouteResponse);
    });
  }
  app.openapi(routes.convertQuote, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      permission: "orders:write",
      input: ConvertQuoteSchema,
      handler: (tx, b, ctx) => convertQuoteCommand(tx, ctx, id, b),
    }).then(asRouteResponse);
  });

  app.openapi(routes.createOrder, (c) =>
    runCommand(c, deps, {
      permission: "orders:write",
      input: CreateOrderSchema,
      handler: (tx, b, ctx) => createOrderCommand(tx, ctx, b, ports),
    }).then(asRouteResponse),
  );
  app.openapi(routes.confirmOrder, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      permission: "orders:write",
      input: EmptyBody,
      handler: (tx, _b, ctx) => confirmOrderCommand(tx, ctx, id, ports),
    }).then(asRouteResponse);
  });
  app.openapi(routes.advanceOrder, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      permission: "orders:fulfil",
      input: AdvanceSchema,
      handler: (tx, b, ctx) => advanceOrderCommand(tx, ctx, id, b, ports),
    }).then(asRouteResponse);
  });
  app.openapi(routes.completeOrder, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      permission: "orders:fulfil",
      input: CompleteSchema,
      handler: (tx, b, ctx) => completeOrderCommand(tx, ctx, id, b, ports),
    }).then(asRouteResponse);
  });
  app.openapi(routes.cancelOrder, (c) => {
    const { id } = c.req.valid("param");
    const canRefund = permits(c, "orders:refund");
    return runCommand(c, deps, {
      permission: "orders:write",
      input: EmptyBody,
      handler: (tx, _b, ctx) => cancelOrderCommand(tx, ctx, id, ports, canRefund),
    }).then(asRouteResponse);
  });
  app.openapi(routes.recordPayment, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      permission: "orders:write",
      input: PaymentSchema,
      handler: (tx, b, ctx) => recordPaymentCommand(tx, ctx, id, b),
    }).then(asRouteResponse);
  });
  app.openapi(routes.putSettings, (c) => {
    const ifMatch = c.req.header("if-match");
    return runCommand(c, deps, {
      permission: "orders:write",
      input: SettingsInputSchema,
      handler: (tx, b, ctx) => putSettingsCommand(tx, ctx, parseIfMatch(ifMatch), b),
    }).then(asRouteResponse);
  });
}
