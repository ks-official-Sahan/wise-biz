# 0041. The entitlement flag check runs before the permission check

Status: Accepted
Date: 2026-12-17

## Context

AGENTS.md non-negotiable 5 says every mutation authorizes first. The P2-09 spec (#21) says "flag checks run after authentication and before the permission check". The two read as a conflict. A plan gap must also be visible to the people it affects: a store member who taps a feature the plan lacks needs "your plan does not include this" (402), not a blank 404. At the same time a caller who could never use the surface must not learn which plan features exist.

## Decision

- Order in `runCommand`: authenticate (401 or 404) -> entitlement flag (402 `ENTITLEMENT_REQUIRED`) -> permission check (404 for a caller without the permission) -> suspended check -> validate -> idempotency -> transaction.
- "Authorize first" keeps its meaning as: no tenant data is read, no body is validated and no state changes before the caller is known to be allowed. The flag check reads only the tenant's plan feature set, never tenant rows.
- With the flag off, any authenticated member of the tenant sees the 402, whatever their permissions. With the flag on, a caller without the permission gets 404.
- Admin and platform surfaces are not flag-gated: they stay 404 for everyone unauthorized (non-negotiable 7).

## Consequences

- Members see plan gaps, so the upgrade prompt works for the roles that can act on it.
- A member without the permission can learn that the tenant's plan lacks a feature. This is plan data the tenant already shows on its Billing page, so it is accepted.
- The permission check still runs for every request that gets past the flag, so a feature that is on is never exposed to the wrong role.
- Tests cover both orders: flag off + permitted caller (402), flag off + unpermitted caller (402), flag on + unpermitted caller (404).

## Considered options

- Permission first: rejected, because members who cannot act would see 404 for a feature the plan lacks and the owner would never see why a button is missing.
- Flag check inside the permission policy: rejected, because the policy matrix is tenant-editable and plan data is not.
