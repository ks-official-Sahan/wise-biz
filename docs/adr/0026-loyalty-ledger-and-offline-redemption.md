# 0026. Loyalty ledger, projection and offline redemption

Status: accepted
Date: 2026-12-08

## Context

P2-05b adds loyalty points: earn on completed sales, redeem at the till, expire, reverse on void and return. Points are money
in disguise, so the ledger must be exact and replayable. Two facts shape the design. Sales cannot call loyalty (modules talk
through contracts and events, and `sales.sale.completed` arrives after the sale committed). And a terminal that is offline
cannot ask the server for a balance, so the server can never reject an offline redemption, only record it.

## Decision

1. **Ledger plus a projection written by `post()`, not a trigger.** `loyalty.points_ledger` is insert-only (`wb_app` and
   `wb_worker` hold INSERT and SELECT, nothing else). `accounts.balance` and `lifetime_earned` are a projection, written only
   by `post(tx, entries[])`: one statement that inserts the ledger rows (`ON CONFLICT DO NOTHING` on
   `(tenant, source_type, source_id, entry_kind, source_line)`, the replay guard) and upserts each account with the sum of the
   rows that were actually new, in customer order so concurrent transactions lock in the same order. A trigger would make the
   invariant structural but needs `SECURITY DEFINER` and hides the write; the precedent (inventory) is an application writer,
   and a column-level grant keeps other code from updating the projection by accident. Posting the same entries twice moves
   the balance once. Risk: a writer that bypasses `post()` breaks "balance equals ledger sum" until noticed. The drift job that
   would detect it is not built in 05b.
2. **Debt plus a flag for offline over-redemption.** The server cannot un-give goods. A post-hoc settlement (a sale arrives with
   a `loyalty` tender and no matching online redemption) debits in full, may take the balance below zero, and sets
   `insufficient_balance` or `over_cap` on the redemption row, with `loyalty.redemption.flagged@v1` for review. A negative
   balance (debt) blocks new online redemptions with 409 `INSUFFICIENT_POINTS`. Reversals after spending can also leave debt;
   it is never clamped, so the ledger sum stays true. Online redemption is a hard gate: the balance is checked under the
   customer's lock and nothing is written when it falls short.
3. **A redemption is linked to its sale by `saleId`.** The POS pre-generates the sale id. `POST /v1/loyalty/redemptions` carries
   `{id, customerId, saleId, points | rewardId}` (the client id is the idempotency key and the primary key). Settlement happens
   when `sales.sale.completed` arrives with a tender of kind `loyalty` (a new entry in `TENDER_KINDS`; no sales schema change).
   An unsettled hold older than `pending_ttl_minutes` is reversed by the abandon sweep.
4. **Acceptance wording.** The step said over-redemption must be prevented. The truthful guarantee is: offline over-redemption is
   prevented at the POS (05c enforces the cap using the synced balance and unsynced redemptions) and is always flagged on the
   server; a balance below zero only arises from a flagged post-hoc settlement or a reversal after spending. The server never
   trusts a device-claimed balance. The cap is `min(floor(offline_cap_bps / 10000 * balance), offline_cap_max_minor in points)`,
   with the maximum held in money minor units and converted by `point_value_minor`.
5. **Earn is the spend rate only.** `points = floor(base * tier.multiplier_bps / (10000 * earn_minor_per_point))`, where `base`
   is the sum of `line.totalMinor - line.taxMinor` and the tier is the one held before this sale. Category and promotion rules
   need a catalog port or a sales event `@v2` and belong to a later slice (05e).
6. **Cumulative floor reversal.** A void or return takes back `floor(points_earned * min(cumulative refund, base) / base)` minus
   what earlier returns already took. So many small partial returns never over- or under-reverse, the total equals the earned
   points at a full refund, and the order of events does not matter (a void or return that arrives before its sale is parked in
   `pending_reversals` and drained when the sale lands). Tiers derive from `lifetime_earned`, which drops on `reverse_earn`, so a
   reversal can demote; `loyalty.tier.changed@v1` is emitted on every change.

Also fixed here: an account is created on the first earn for a sale with a customer (auto-enrol); `customers.customer.erased@v1`
writes an `erase` row that zeroes the balance and closes the account; settings are one row changed with `If-Match` on its
version (the first PUT carries version 0 and seeds the tier "Member", 0 points, 10000 bps); no PII appears in events or logs.

## Consequences

- The ledger is not partitioned (fine at per-customer scale; partition and archive before volume). There is no integrity drift
  job, no resolve endpoint for flagged redemptions (05d) and no POS sync dataset or `loyalty_redeem` sync command (05c).
- Sales cannot verify a loyalty tender, so a tender with no matching redemption, or a mismatched amount, is found and flagged
  only after the sale. Review of flagged redemptions needs the console (05d).
- Existing tenants get the `loyalty:*` grants from tenancy migration 0011; new tenants from `DEFAULT_ROLE_GRANTS`.
- Returns without a sale id or sale line cannot reverse points. This is a known, documented loss.
- Restored points from a void or abandoned hold carry a fresh expiry.
