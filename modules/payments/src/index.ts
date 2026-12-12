import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import {
  acceptsOnline,
  openLinkIntent,
  openOrderIntent,
  orderRedirect,
  quoteLink,
  refundOrderCaptures,
} from "./application/online.ts";
import { claimSaleTender, refundSaleCaptures } from "./application/terminal.ts";
import { PAYMENT_EVENTS } from "./events.ts";
import { mountPaymentsRoutes } from "./http.ts";

import type { LinkRef, OrderRefundCtx, PayCtx, ShopperPayCtx } from "./application/online.ts";
import type { PaymentsDeps } from "./port.ts";
import type { TxHandle } from "@wise-biz/db";
import type pg from "pg";

export * from "./events.ts";
export { transition, isOpen } from "./domain.ts";
export type { Decision, IntentState } from "./domain.ts";
export {
  EXPIRY_SCAN_SQL,
  MAX_REFUND_ATTEMPTS,
  REFUND_SCAN_SQL,
  runExpiry,
  runRefunds,
  runSettlement,
  runUnclaimed,
  UNCLAIMED_AFTER_MS,
} from "./jobs.ts";
export type { JobDeps } from "./jobs.ts";
export type { OrderPaymentPort, PayLink, PayLinkIssuer, PaymentsDeps } from "./port.ts";
export type { IntentView } from "./schemas.ts";
export type { LinkRef, OrderRefundCtx, PayCtx, ShopperPayCtx } from "./application/online.ts";

/** Terminal QR facet (P2-08b-3): sales claims captures and queues their refunds, in the sales tx. */
export const saleTenders = { claim: claimSaleTender, refund: refundSaleCaptures };

export const PAYMENTS_PERMISSIONS = definePermissions("payments", ["read", "write", "refund"]);

/** Online payments (P2-08a, ADR 0032): intents, signed webhook, refunds. Jobs are wired by apps/workers. */
export function createPayments(deps: PaymentsDeps) {
  const module = defineModule({
    name: "payments",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: PAYMENTS_PERMISSIONS,
    events: PAYMENT_EVENTS,
    routes: (app, d) => {
      mountPaymentsRoutes(app, d, deps);
    },
  });
  /** Pay-online facet for the storefront (P2-08b): open in the caller's tx, redirect after commit. */
  const storefront = {
    accepts: (currency: string) => acceptsOnline(deps, currency),
    open: (tx: TxHandle, t: ShopperPayCtx, orderId: string) =>
      openOrderIntent(tx, deps, t, orderId),
    redirect: (
      pool: pg.Pool,
      t: ShopperPayCtx,
      intentId: string,
      returnUrl: string,
      log: { error(o: object, m?: string): void },
    ) => orderRedirect(pool, deps, t, intentId, returnUrl, log),
  };
  /** Order cancel facet (P2-08b): queue gateway refunds for the order's online captures, in the orders tx. */
  const orderRefunds = {
    refund: (
      tx: TxHandle,
      t: OrderRefundCtx,
      req: { orderId: string; currency: string; amountMinor: number },
    ) => refundOrderCaptures(tx, t, req),
  };
  /** Pay-link facet for the shortlinks page (P2-08b-4): quote and open in the caller's tx, redirect after commit. */
  const links = {
    quote: (tx: TxHandle, tenantId: string, link: Pick<LinkRef, "orderId" | "amountMinor">) =>
      quoteLink(tx, deps, tenantId, link),
    open: (tx: TxHandle, t: PayCtx, link: LinkRef) => openLinkIntent(tx, deps, t, link),
    redirect: (
      pool: pg.Pool,
      t: PayCtx,
      intentId: string,
      returnUrl: string,
      log: { error(o: object, m?: string): void },
    ) => orderRedirect(pool, deps, t, intentId, returnUrl, log),
  };
  return { module, storefront, orderRefunds, saleTenders, links };
}

export type PaymentsStorefront = ReturnType<typeof createPayments>["storefront"];
export type PaymentsLinks = ReturnType<typeof createPayments>["links"];
