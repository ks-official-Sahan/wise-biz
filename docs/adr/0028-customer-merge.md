# 0028. Customer duplicate merge

Status: Accepted
Date: 2026-12-09

## Context

A terminal quick-create keeps its own id even when its phone or email already belongs to another customer (ADR 0027). The
clashing field is dropped and `possible_duplicate_of` points at the holder. Two profiles then exist for one person.
The console (P2-05d) must fold them into one. Constraints:

- A sale, a loyalty account and queued offline sale commands name the customer id. That id must not become invalid.
- Phone, email and note are ciphertext bound to the row id (AAD), so they cannot move as raw bytes.
- Ledgers are insert-only, and modules talk through events (AGENTS.md rules 6 and 9). Customers cannot touch loyalty rows.

## Decision

1. **Tombstone, not delete.** Migration 0003 adds `merged_into` and `merged_at` (both set or both null, never on an
   erased row, never self-referencing). The source row stays. Lists, name search and phone/email lookup skip merged rows.
   `GET /v1/customers/{id}` on a merged source still answers, with `mergedInto` set, so the console can redirect.
2. **`POST /v1/customers/{id}/merge {intoId}`**, permission `customers:write`, idempotent on the `Idempotency-Key`.
   - Same id: 422. Missing id, or one outside the tenant: 404. Either already merged or erased: 409.
   - The target keeps its fields. The source's phone, email and note move only where the target has none; they are
     decrypted with the source id and re-encrypted with the target id. The source's own copies are cleared, which frees
     the partial unique indexes for the moved hash.
   - Addresses are re-pointed to the target (their ciphertext is bound to the address id). A moved default stays default
     only when the target had no address.
   - Consent records stay on the source as evidence. The target keeps its own latest consent. Nothing new is recorded.
   - `possible_duplicate_of` is cleared on the pair; flags on third customers that named the source now name the target.
   - One transaction writes the changes, an audit row (ids and field names, no PII) and the outbox event
     `customers.customer.merged` v1 `{customerId: source, intoId, mergedAt}`.
3. **`POST /v1/customers/{id}/duplicate/dismiss`** clears the flag (audit, `customers.customer.updated`).
   `GET /v1/customers?duplicates=true` lists flagged customers. The console summary carries `possibleDuplicateOf` and
   `mergedInto`. The terminal summary does not.
4. **Loyalty follows the event.** Loyalty consumes `customers.customer.merged` (consumer `loyalty.earn`) and, in one
   transaction, records the alias `loyalty.customer_aliases` source to target, writes a `merge_out` row on the source
   (closing it) and a `merge_in` row on the target (`source_type` `merge`, `source_id` the source customer, so the
   ledger's replay key makes a redelivery a no-op), moves balance and lifetime, and recomputes the target's tier. Lapsed
   points are expired first and not carried over. Terminals that are offline and still hold the old id keep working:
   earn, redemption, settlement and account lookup resolve the alias with one primary-key lookup, so they land on the
   target. A chain (A into B, then B into C) is collapsed on write. A void after the merge credits the target.
   Limit: moved points have no expiry date on the target (shortcut, noted in the consumer).

## Consequences

- A merge cannot be undone through the API. The tombstone keeps the link, and consent history, for audit.
- Until the loyalty consumer runs, points stay on the source account. The merge itself does not wait for it. The loyalty
  alias and the point move are one transaction, so they appear together.
- Sales that name the source keep that id. Reports that group by customer must resolve `merged_into`.
- Merge reuses `customers:write`. A dedicated `customers:merge` permission is the upgrade if tenants want to restrict it.
