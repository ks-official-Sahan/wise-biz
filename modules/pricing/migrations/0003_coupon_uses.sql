-- Coupon use counter (P1-03b / P1-05 follow-up): the pricing.coupon-uses consumer (wb_worker) adds one use per coupon
-- per completed sale. Least privilege: it reads only what the conditional UPDATE needs and writes only `uses`.
-- coupons_uses_cap stays the backstop; RLS (tenant_isolation) applies, the bus sets app.tenant_id per event.
GRANT SELECT (tenant_id, id, code, max_uses, uses) ON pricing.coupons TO wb_worker;
GRANT UPDATE (uses) ON pricing.coupons TO wb_worker;
