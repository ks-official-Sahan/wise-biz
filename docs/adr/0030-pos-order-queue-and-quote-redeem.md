# 0030. POS order queue and quote redeem (P2-06d)

Status: Accepted
Date: 2026-12-09

## Context

P2-06a–c built quotes and orders on the server and in the console. The till must also work them: staff pick, pack and
hand over orders at the counter, and a customer walks in with a quote number and pays for it. Device writes reach the
server only as signed sync commands (ADR 0015); `runCommand` needs a session user, so the console routes do
not fit a terminal. The checkout hot path must never wait on the network.

## Decision

1. **Three new sync commands:** `advance_order`, `complete_order` and `redeem_quote`, with contracts in
   `@wise-biz/contracts` (`orders/commands.ts`). Each carries the `operatorId` of the signed-in operator. The orders
   module exposes terminal handlers next to its HTTP module (`createOrders` returns `{module, terminal}`, as customers
   does). The handlers reuse the console command internals, so transition and payment rules live in one place.
2. **Branch and operator checks.** A handler treats an order or quote outside the terminal's branch as not found. The
   operator must hold `orders:fulfil` (advance, complete) or `sales:sell` (redeem), checked through a new
   `OperatorsPort` bridged in `apps/api` with the same membership query sales uses. Audit rows use actor type
   `device`; outbox events carry a device actor.
3. **Two signed reads:** `GET /v1/orders/terminal/queue` (the branch's confirmed to ready orders, lines batch-loaded)
   and `GET /v1/orders/terminal/quotes/by-no/{no}` (a sent or accepted, unexpired quote of the branch). Both are online
   only and fail soft on the till; selling without them is unaffected.
4. **Quote to sale.** The till loads quote lines into the cart with the frozen unit price as a price override and
   `detail.quoteId` on the line. The sale is an ordinary `complete_sale`. Tender queues `redeem_quote` in the same
   local transaction right after the sale, so the quote converts only after the sale is recorded (sync applies in
   device order). `quotes.converted_sale_id` records the sale.
5. **Completing an order creates no sale.** Payment was already taken against the order; completion commits
   reservations and messages the customer, as in the console.

## Consequences

- An operator without `sales:price_override` who redeems a quote produces a sale flagged
  `price_override_unauthorized` (the flag, not a rejection, is the existing sales rule). Follow-up: let sales treat a
  line whose `detail.quoteId` names a quote of the same tenant as an authorized price. Needs a sales-to-orders port.
- A quote whose sale syncs while the quote expired in between is rejected on redeem; the sale stands. Staff see the
  rejected command in the sync log.
- The orders module gains a port; tests stub it.
