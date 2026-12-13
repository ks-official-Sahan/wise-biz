import { z } from "zod";

import type { PoolClient } from "pg";

/**
 * Tolerant reader of `sales.sale.completed@v1` and `sales.sale.voided@v1`: only the coupon codes (consumer-driven, no
 * import of the sales module). A void written before the field existed carries none.
 */
const SaleCompleted = z.object({
  tenantId: z.string(),
  data: z.object({ saleId: z.string(), coupons: z.array(z.string()).default([]) }),
});

export const COUPON_USES_CONSUMER = "pricing.coupon-uses";

export interface CouponUsesConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: { readonly type: string; readonly payload: unknown },
    ctx: {
      readonly client: PoolClient;
      readonly logger?: { warn(obj: object, msg?: string): void };
    },
  ) => Promise<void>;
}

/**
 * Counts one use per coupon on each completed sale and gives it back when the sale is voided (never below 0). A return
 * keeps the use: the coupon was spent on a sale that stands. Shortcut: a voided sale whose use was never counted (sold
 * offline past the cap, completed before this consumer existed, or its completed event dead-lettered) still gives one
 * back, so `uses` can read low; exact needs a per-sale use row.
 * Each completed sale counts once; the bus runs it once per event (processed_events). The quote refuses
 * an exhausted coupon, but an offline till can still sell past the cap: that sale already happened, so it is never
 * rejected or retried. Its coupon stays at max_uses and the overrun is logged. Index: coupons_code_key.
 */
export function createCouponUsesConsumer(): CouponUsesConsumer {
  return {
    name: COUPON_USES_CONSUMER,
    events: ["sales.sale.completed@v1", "sales.sale.voided@v1"],
    maxAttempts: 5,
    handle: async (event, ctx) => {
      const { tenantId, data } = SaleCompleted.parse(event.payload);
      const codes = [...new Set(data.coupons.map((c) => c.toLowerCase()))];
      if (codes.length === 0) return;
      if (event.type === "sales.sale.voided") {
        await ctx.client.query(
          `update pricing.coupons set uses = uses - 1
            where tenant_id = $1 and lower(code) = any($2::text[]) and uses > 0`,
          [tenantId, codes],
        );
        return;
      }
      const counted = await ctx.client.query<{ code: string }>(
        `update pricing.coupons set uses = uses + 1
          where tenant_id = $1 and lower(code) = any($2::text[]) and (max_uses is null or uses < max_uses)
          returning lower(code) as code`,
        [tenantId, codes],
      );
      if (counted.rows.length === codes.length) return;
      const done = new Set(counted.rows.map((r) => r.code));
      const over = await ctx.client.query<{ n: number }>(
        `select count(*)::int as n from pricing.coupons
          where tenant_id = $1 and lower(code) = any($2::text[]) and max_uses is not null and uses >= max_uses`,
        [tenantId, codes.filter((c) => !done.has(c))],
      );
      const n = over.rows[0]?.n ?? 0;
      if (n > 0) {
        ctx.logger?.warn(
          { tenantId, saleId: data.saleId, coupons: n },
          "a sale used a coupon past its limit (sold offline); the sale stands",
        );
      }
    },
  };
}
