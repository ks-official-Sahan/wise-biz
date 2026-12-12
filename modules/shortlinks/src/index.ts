import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";

import { mountReceiptPage } from "./http.ts";
import { mountPayPage } from "./pay.ts";

import type { PayLinkPayments } from "./pay.ts";

export { applyReceiptLink, createReceiptLinkConsumer, SHORTLINKS_CONSUMER } from "./consumer.ts";
export type { ReceiptLinkConsumer } from "./consumer.ts";
export { createPayLinkIssuer, normalizePayCode } from "./pay.ts";
export type { PayCtx, PayLinkInput, PayLinkPayments } from "./pay.ts";

/**
 * Public pages: digital receipts (`/r/:code`) and, when a payments port is given, pay links (`/p/:code`). No user
 * permissions, no emitted events. Its consumer is registered in apps/workers, and its routes are mounted by
 * apps/api (both outside this module).
 */
export function createShortlinks(
  opts: { pay?: { payments: PayLinkPayments; baseUrl: string } } = {},
) {
  const { pay } = opts;
  return defineModule({
    name: "shortlinks",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: [],
    events: [],
    routes: (app, deps) => {
      mountReceiptPage(app, deps);
      if (pay !== undefined) mountPayPage(app, deps, pay);
    },
  });
}

/** Receipts only: `/p/*` is not mounted. */
export const shortlinksModule = createShortlinks();
