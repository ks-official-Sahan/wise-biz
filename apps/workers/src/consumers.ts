import { uuidv7 } from "@wise-biz/ids";
import { createBillingUsageConsumer } from "@wise-biz/module-billing";
import { createImportConsumer } from "@wise-biz/module-catalog";
import { createCustomerStatsConsumer } from "@wise-biz/module-customers";
import { createDowngradeConsumer as createDeviceDowngradeConsumer } from "@wise-biz/module-devices";
import { createInventoryFactsConsumer, createLowStockConsumer } from "@wise-biz/module-inventory";
import { createLoyaltyConsumer } from "@wise-biz/module-loyalty";
import { createNotificationsConsumer } from "@wise-biz/module-notifications";
import { createCouponUsesConsumer, createPricingFactsConsumer } from "@wise-biz/module-pricing";
import { createReportingConsumer } from "@wise-biz/module-reporting";
import { createSearchProjectionConsumer } from "@wise-biz/module-search";
import { createReceiptLinkConsumer } from "@wise-biz/module-shortlinks";
import { createStorefrontPurgeConsumer, noopPurger } from "@wise-biz/module-storefront";
import { createSyncChangesConsumer } from "@wise-biz/module-sync";
import {
  createDowngradeConsumer as createTenancyDowngradeConsumer,
  createInviteEmailConsumer,
  permissionHolders,
} from "@wise-biz/module-tenancy";

import type { ConsumerDefinition } from "@wise-biz/events";
import type { ImportJobDeps } from "@wise-biz/module-catalog";
import type { CachePurger } from "@wise-biz/module-storefront";
import type { ChangeNotice } from "@wise-biz/module-sync";
import type { MailSender } from "@wise-biz/module-tenancy";

export interface ConsumerDeps {
  /** Realtime hint sink (Redis pub/sub in production); omit to run without hints (terminals poll). */
  readonly notify?: (notice: ChangeNotice) => void;
  /** Real mailer in production (@wise-biz/mailer), a capture mailer in tests. */
  readonly mailer: MailSender;
  readonly consoleUrl: string;
  readonly inviteSecret: string;
  /** Storefront CDN purge-by-tag (Cloudflare when CF_* is set); omit to skip purging (edge TTL is 5 s anyway). */
  readonly purger?: CachePurger;
  /** Catalog import job (ADR 0012): the wb_worker pool, object storage, and where job failures are reported. */
  readonly imports: {
    readonly pool: ImportJobDeps["pool"];
    readonly store: ImportJobDeps["store"];
    readonly onError: (err: unknown, importId: string) => void;
  };
}

/**
 * Consumers run by this worker. Each module appends its own here as it ships. The invite-email consumer is built from
 * the deps the worker resolves from env (see worker.ts), so the mailer is never constructed at import time.
 */
export function createConsumers(deps: ConsumerDeps): readonly ConsumerDefinition[] {
  // Structural match: the module's consumer is a plain object with the ConsumerDefinition shape.
  return [
    createInviteEmailConsumer(deps),
    createSearchProjectionConsumer(),
    createPricingFactsConsumer(),
    createCouponUsesConsumer(),
    createInventoryFactsConsumer(),
    createSyncChangesConsumer(deps.notify),
    createReceiptLinkConsumer(),
    createBillingUsageConsumer(),
    createTenancyDowngradeConsumer({ ids: { uuidv7 }, now: () => new Date() }),
    createDeviceDowngradeConsumer({ ids: { uuidv7 }, now: () => new Date() }),
    createReportingConsumer({
      zoneOf: async (client, tenantId, branchId) => {
        const r = await client.query<{ timezone: string }>(
          "SELECT timezone FROM tenancy.branches WHERE tenant_id = $1 AND id = $2",
          [tenantId, branchId],
        );
        return r.rows[0]?.timezone ?? null;
      },
    }),
    createLoyaltyConsumer(),
    createCustomerStatsConsumer(),
    createStorefrontPurgeConsumer(deps.purger ?? noopPurger),
    createNotificationsConsumer({
      holders: permissionHolders,
      // Stage 1 only flags email and push; the delivery loop in worker.ts sends them (ADR 0018).
      channels: { email: true, push: true },
    }),
    createLowStockConsumer({ pool: deps.imports.pool, ids: { uuidv7 }, now: () => new Date() }),
    createImportConsumer(
      {
        pool: deps.imports.pool,
        store: deps.imports.store,
        ids: { uuidv7 },
        clock: { now: () => Date.now() },
      },
      deps.imports.onError,
    ),
  ];
}
