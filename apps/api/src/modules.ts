import { createAuditModule } from "@wise-biz/module-audit";
import { createBillingModule } from "@wise-biz/module-billing";
import { createCatalogModule } from "@wise-biz/module-catalog";
import { createCustomers, envKeyWrapper } from "@wise-biz/module-customers";
import { createDevicesModule } from "@wise-biz/module-devices";
import { createInfraModule } from "@wise-biz/module-infra";
import { batchSalePrices, createInventoryModule } from "@wise-biz/module-inventory";
import { createLoyaltyModule } from "@wise-biz/module-loyalty";
import { notificationsModule } from "@wise-biz/module-notifications";
import { createOrders } from "@wise-biz/module-orders";
import { createPayments } from "@wise-biz/module-payments";
import { createPricingModule } from "@wise-biz/module-pricing";
import { createProcurementModule } from "@wise-biz/module-procurement";
import { createReportingModule } from "@wise-biz/module-reporting";
import {
  createSalesModule,
  priceOverrideEvidence,
  returnWithoutReceiptEvidence,
  shiftEvidence,
  voidEvidence,
} from "@wise-biz/module-sales";
import { createSearchModule } from "@wise-biz/module-search";
import { createPayLinkIssuer, createShortlinks } from "@wise-biz/module-shortlinks";
import { createStorefrontModule } from "@wise-biz/module-storefront";
import { createSupportModule } from "@wise-biz/module-support";
import { createSyncModule } from "@wise-biz/module-sync";
import { templateModule } from "@wise-biz/module-template";
import { createTenancyModule } from "@wise-biz/module-tenancy";
import { createThemingModule } from "@wise-biz/module-theming";
import { createMemoryStore } from "@wise-biz/storage";

import { ordersPorts } from "./orders-ports.ts";
import { procurementRefs, procurementStock } from "./procurement-ports.ts";
import { storefrontPorts } from "./storefront-ports.ts";
import { createSyncPorts } from "./sync-ports.ts";

import type { AnalyticsStore } from "@sahan-sac/analytics-kit";
import type { NonceStore } from "@wise-biz/http-signatures";
import type { Mailer } from "@wise-biz/mailer";
import type { InvoiceGateway, TokenIssuer } from "@wise-biz/module-billing";
import type { CustomersDeps } from "@wise-biz/module-customers";
import type { BranchExists, IsActiveMember } from "@wise-biz/module-devices";
import type { GapEvidencePorts, LocationExists } from "@wise-biz/module-inventory";
import type { WbModule } from "@wise-biz/module-kit";
import type { OrdersDeps } from "@wise-biz/module-orders";
import type { PaymentsDeps } from "@wise-biz/module-payments";
import type { OnSyncMetric, RealtimeOptions } from "@wise-biz/module-sync";
import type { ActiveTenantSetter, TenancyModuleOptions } from "@wise-biz/module-tenancy";
import type { CapStore } from "@wise-biz/rate-limit";
import type { ObjectStore } from "@wise-biz/storage";
import type pg from "pg";

/**
 * Mounted modules, in registry order (modules/registry.json; identity is global and mounted by the kernel at
 * /v1/auth/*). devOnly ones are skipped in production. Tenancy gets its narrow session port and its invite secret from
 * the kernel.
 */
export function createModules(
  sessions: ActiveTenantSetter,
  tenancy: TenancyModuleOptions,
  // No defaults for these two: a caller that forgot them in production would hash PINs with a public pepper and keep
  // uploads in memory. Only `docModules` below supplies docs-only values.
  devices: { nonces: NonceStore; pinPepper: string },
  /** Object storage (imports, media). */
  store: ObjectStore,
  /** CUSTOMER_KEK decoded: the 32-byte master key that wraps every tenant's customer data keys. */
  customers: { kek: Uint8Array },
  /** Realtime stream tickets (apps/realtime); omitted when the service is not configured. */
  realtime: RealtimeOptions | undefined,
  /** Sync push metrics sink (apply latency, batch size, rejections). */
  syncMetric: OnSyncMetric | undefined,
  /** Online store: tenant subdomain base, public media origin, shopper token key, and the mailer for sign-in codes. */
  storefront: {
    baseDomain?: string;
    mediaBaseUrl?: string;
    shopperSecret: string;
    mailer: Mailer;
    /** Traffic analytics per tenant (P2-07d); absent when Redis analytics is not wired. */
    analytics?: (tenantId: string) => AnalyticsStore;
  },
  /**
   * Online payment gateway (dev: the simulator and its sandbox routes); no gateway means intents are refused.
   * payLinkBaseUrl: public origin of `/p/:code`; absent turns pay links off (creating one is a 409, `/p/*` is 404).
   */
  payments: Pick<PaymentsDeps, "gateway" | "sandbox" | "hostedPage"> & {
    payLinkBaseUrl?: string;
  } = {
    gateway: undefined,
  },
  /** Signs the entitlement token terminals pull (ADR 0040); absent in dev without a key: terminals then see none. */
  entitlementTokens?: TokenIssuer,
  /** wise-biz's own merchant gateway for platform invoice pay links (ADR 0039); absent: bank transfer only. */
  billingGateway?: InvoiceGateway,
  /** wb_platform pool for billing's and infra's platform-staff routes (ADR 0051); absent: those routes fail. */
  platformPool?: pg.Pool,
  /** Redis cap on snapshotted platform writes; absent: they are refused. */
  writeCap?: CapStore,
): readonly WbModule[] {
  // Customers is built first: its terminal quick-create (a sync command) shares the module's key cache.
  // Orders is built before sync: its terminal commands (advance, complete, redeem) go through sync push.
  // Orders and payments call each other; the cancel refund port binds to payments after both exist.
  const gatewayRefunds: OrdersDeps["gatewayRefunds"] = {
    refund: (tx, t, req) => paymentsModule.orderRefunds.refund(tx, t, req),
  };
  const ordersModule = createOrders({ ...ordersPorts, gatewayRefunds });
  const { payLinkBaseUrl, ...gateway } = payments;
  // Pay links: shortlinks stores the link in the payments command tx; its page opens intents through payments.links.
  const payLinks = payLinkBaseUrl === undefined ? undefined : createPayLinkIssuer(payLinkBaseUrl);
  const paymentsModule = createPayments({
    ...gateway,
    orders: ordersModule.payments,
    ...(payLinks && { payLinks }),
  });
  const customersModule = createCustomers({
    keyWrapper: envKeyWrapper(customers.kek),
    refs: { tenantCountry },
  });
  return [
    createAuditModule(sessions),
    createInfraModule({ platformPool }),
    createTenancyModule(sessions, tenancy),
    createBillingModule({
      platformPool,
      writeCap,
      ...(billingGateway !== undefined && { gateway: billingGateway }),
    }),
    createDevicesModule({
      branchExists,
      nonces: devices.nonces,
      pin: { pepper: new TextEncoder().encode(devices.pinPepper), isActiveMember },
      ...(entitlementTokens && { entitlementKeys: entitlementTokens.publicKeys }),
    }),
    createCatalogModule({ store }),
    // A batch with its own sale price wins over the list in the quote (inventory owns batches).
    createPricingModule({ batchPrices: batchSalePrices }),
    createInventoryModule({ locationExists, gapEvidence }),
    // Commands arrive through sync (P1-06), which applies them with salesPorts (sales-ports.ts).
    createSalesModule(),
    // Terminals push signed command batches here; each command goes to its owning module through syncPorts.
    createSyncModule(
      createSyncPorts(
        store,
        customersModule,
        ordersModule.terminal,
        syncMetric,
        paymentsModule.saleTenders,
      ),
      {},
      realtime,
      entitlementTokens,
    ),
    createSearchModule(),
    // Public digital receipts (/r/:code) and pay links (/p/:code); the sale-to-link consumer runs in apps/workers.
    createShortlinks({
      store,
      ...(payLinkBaseUrl === undefined
        ? {}
        : { pay: { payments: paymentsModule.links, baseUrl: payLinkBaseUrl } }),
    }),
    // The store's look: versioned themes and receipt templates (P1-13c).
    createThemingModule({ store }),
    // Suppliers, price lists and purchase orders; receiving posts stock through the inventory port (P2-03a).
    createProcurementModule({ stock: procurementStock, refs: procurementRefs }),
    // MIS reports read the rollups the worker maintains (P1-14).
    createReportingModule({ store }),
    notificationsModule,
    // Tenant help tickets (P2-15a). Billing (P2) has no plan source yet, so every tenant gets the free-plan SLA.
    createSupportModule({
      refs: { branchExists },
      plans: () => Promise.resolve("free"),
    }),
    // Customer profiles with PII under per-tenant envelope encryption (P2-05a).
    customersModule.module,
    // Points ledger, tiers, rewards and redemptions; earning runs in apps/workers (P2-05b).
    createLoyaltyModule(),
    // Quotes, orders and layaway; stock holds via inventory reservations; expiry sweep in apps/workers (P2-06a).
    ordersModule.module,
    // Online payments: intents, signed gateway webhooks, refunds; expiry and refund retries run in apps/workers (P2-08a).
    paymentsModule.module,
    // Online store read side: site settings, tenant-by-host, public catalogue; CDN purge runs in apps/workers (P2-07a).
    // Checkout (P2-07c): email sign-in codes, pickup orders through the orders module; pay online via payments (P2-08b).
    createStorefrontModule(
      storefrontPorts(storefront.mediaBaseUrl, {
        customers: customersModule,
        orders: ordersModule.storefront,
        payments: paymentsModule.storefront,
        mailer: storefront.mailer,
      }),
      {
        baseDomain: storefront.baseDomain ?? "shop.localhost",
        shopperSecret: storefront.shopperSecret,
        analytics: storefront.analytics,
      },
    ),
    templateModule,
  ];
}

/**
 * Devices needs "does this branch exist in the tenant?" and tenancy owns branches. The composition root bridges the
 * two with one indexed query in the caller's tenant transaction (RLS applies), so neither module reads the other.
 */
const branchExists: BranchExists = async (tx, tenantId, branchId) => {
  const r = await tx.query(
    "select 1 from tenancy.branches where tenant_id = $1 and id = $2 and archived_at is null",
    [tenantId, branchId],
  );
  return r.rowCount === 1;
};

/** Stock lives at locations, and tenancy owns them (same bridge as branchExists). */
// Gap-case evidence (P2-04b): sales reads its own tables; shifts are per branch, so the case location's branch comes
// from tenancy first (an archived location still has one: old cases keep their evidence).
const gapEvidence: GapEvidencePorts = {
  voids: voidEvidence,
  returnsWithoutReceipt: returnWithoutReceiptEvidence,
  priceOverrides: priceOverrideEvidence,
  operatorsOnShift: async (tx, tenantId, q) => {
    const r = await tx.query<{ branch_id: string }>(
      "select branch_id from tenancy.locations where tenant_id = $1 and id = $2",
      [tenantId, q.locationId],
    );
    const branchId = r.rows[0]?.branch_id;
    return branchId === undefined
      ? []
      : shiftEvidence(tx, tenantId, { branchId, locationId: q.locationId, from: q.from, to: q.to });
  },
};

const locationExists: LocationExists = async (tx, tenantId, locationId) => {
  // Archived locations are refused like archived branches (branchExists above): stock cannot be posted to them.
  const r = await tx.query(
    "select 1 from tenancy.locations where tenant_id = $1 and id = $2 and archived_at is null",
    [tenantId, locationId],
  );
  return r.rowCount === 1;
};

/** PIN logins need an ACTIVE membership in the terminal's business (tenancy owns memberships). */
const isActiveMember: IsActiveMember = async (tx, tenantId, userId) => {
  const r = await tx.query(
    "select 1 from tenancy.memberships where tenant_id = $1 and user_id = $2 and status = 'active'",
    [tenantId, userId],
  );
  return r.rowCount === 1;
};

/** Phone numbers default to the tenant's country calling code (tenancy owns the tenant row; same bridge as above). */
export const tenantCountry: CustomersDeps["refs"]["tenantCountry"] = async (tx, tenantId) => {
  const r = await tx.query<{ country: string | null }>(
    "select country from tenancy.tenants where tenant_id = $1",
    [tenantId],
  );
  return r.rows[0]?.country ?? null;
};

const unwiredNonces: NonceStore = {
  claim: () => Promise.reject(new Error("device nonces are not wired")),
};

/** Route/permission shapes only (OpenAPI generation, tests): the session port is not wired and must never be called. */
export const docModules: readonly WbModule[] = createModules(
  {
    setActiveTenant: () => Promise.reject(new Error("docModules: session port is not wired")),
    displayNames: () => Promise.reject(new Error("docModules: session port is not wired")),
  },
  {},
  { nonces: unwiredNonces, pinPepper: "docs-only-pepper-never-used-for-real-pins" },
  createMemoryStore(),
  // Docs only: an all-zero key that never encrypts real customer data.
  { kek: new Uint8Array(32) },
  // So the OpenAPI document lists the stream-ticket route; the secret never signs a real ticket.
  { secret: "docs-only-secret-never-used-for-real-tickets", url: "https://realtime.example.test" },
  undefined,
  {
    shopperSecret: "docs-only-secret-never-signs-shopper-tokens",
    mailer: { send: () => Promise.reject(new Error("docModules: mailer is not wired")) },
  },
);
