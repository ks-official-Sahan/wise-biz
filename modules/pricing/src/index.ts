import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { PRICING_EVENTS } from "./events.ts";
import { mountRoutes } from "./http.ts";

import type { BatchPrices } from "./application/quote.ts";
import type { WbModule } from "@wise-biz/module-kit";

export {
  FeeUpsertedV1,
  FxRateRecordedV1,
  PriceChangedV1,
  PriceListUpsertedV1,
  PromotionArchivedV1,
  PromotionPublishedV1,
  TaxRegionUpsertedV1,
} from "./events.ts";
export { COUPON_USES_CONSUMER, createCouponUsesConsumer } from "./coupon-uses.ts";
export type { CouponUsesConsumer } from "./coupon-uses.ts";
export { createPricingFactsConsumer, PRICING_FACTS_CONSUMER } from "./projection.ts";
export type { PricingFactsConsumer } from "./projection.ts";
export { quote } from "./application/quote.ts";
export {
  getPriceList,
  knownFxRates,
  listPriceLists,
  pricesByVariant,
  setPricesCommand,
} from "./application/setup.ts";
export {
  createPromotionCommand,
  getPromotion,
  transitionPromotionCommand,
} from "./application/promotions.ts";
export { CreatePromotionSchema, SetPricesSchema } from "./schemas.ts";
export { FX_PAIRS_SQL, FX_SYSTEM_ACTOR, runFxRefresh } from "./jobs.ts";
export { createEcbProvider, ECB_DAILY_URL } from "./ecb.ts";
export type { FxJobDeps, FxPair, FxRateProvider } from "./jobs.ts";
export type { BatchPrices, Quote } from "./application/quote.ts";

export const PRICING_PERMISSIONS = definePermissions("pricing", ["read", "write"]);

/** Price lists, tax regions, fees, promotions, coupons, FX rates and the server-side quote (same engine as devices). */
export function createPricingModule(opts: { batchPrices?: BatchPrices } = {}): WbModule {
  return defineModule({
    name: "pricing",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: PRICING_PERMISSIONS,
    events: [...PRICING_EVENTS],
    routes: (app, deps) => {
      mountRoutes(app, deps, opts.batchPrices);
    },
  });
}
