# 0038. Pay-as-you-go is a billing mode, not a grant

Status: Accepted
Date: 2026-12-15

## Context

`docs/features/subscriptions.md` listed `payg` as a grant source next to `promo` and `manual`. Grants change which features and limits a tenant gets. Pay-as-you-go changes how the tenant is charged: per unit used (transaction, terminal-day, AI call), invoiced monthly. Mixing the two would make one table answer two questions, so a pay-as-you-go tenant's entitlements and its charges could drift apart.

## Decision

- Pay-as-you-go is a **billing mode** on the subscription, carried by a Pay-as-you-go plan that has per-unit prices. A subscription is either fixed-price or pay-as-you-go.
- Grants are `promo | manual` only. They change entitlements and never prices.
- Only tenants a platform admin marks `payg_eligible` may be put on the pay-as-you-go plan.
- Usage counters feed the pay-as-you-go platform invoice. Fixed-price plans still keep usage counters, for quotas and the usage bars.

## Consequences

`docs/features/subscriptions.md` is updated to match. P2-09 (issue #21) follows this ADR.
