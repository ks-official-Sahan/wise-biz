import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";

import { mountReceiptPage } from "./http.ts";
import { mountPayPage } from "./pay.ts";

import type { PayLinkPayments } from "./pay.ts";
import type { ObjectStore } from "@wise-biz/storage";

export {
  applyReceiptLink,
  applyTenantLogo,
  createReceiptLinkConsumer,
  SHORTLINKS_CONSUMER,
} from "./consumer.ts";
export type { ReceiptLinkConsumer } from "./consumer.ts";
export { createPayLinkIssuer, normalizePayCode } from "./pay.ts";
export type { PayCtx, PayLinkInput, PayLinkPayments } from "./pay.ts";

/**
 * Public pages: digital receipts (`/r/:code`) and, when a payments port is given, pay links (`/p/:code`). With an
 * object store the receipt shows the business logo (`/r/:code/logo`). No user permissions, no emitted events. Its consumer is registered in apps/workers, and its routes are mounted by
 * apps/api (both outside this module).
 */
export function createShortlinks(
  opts: { store?: ObjectStore; pay?: { payments: PayLinkPayments; baseUrl: string } } = {},
) {
  const { store, pay } = opts;
  return defineModule({
    name: "shortlinks",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: [],
    events: [],
    routes: (app, deps) => {
      mountReceiptPage(app, deps, store);
      if (pay !== undefined) mountPayPage(app, deps, pay);
    },
  });
}

/** Receipts only, without the logo: `/p/*` and `/r/:code/logo` are not mounted. */
export const shortlinksModule = createShortlinks();
