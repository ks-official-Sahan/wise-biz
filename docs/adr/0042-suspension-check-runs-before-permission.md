# 0042. The suspension check runs before the permission check, at the kernel

Status: Accepted
Date: 2026-12-17

## Context

Spec #21: "Suspended blocks shift open and console writes except billing" and "An open shift is never cut off". Only `runCommand` checked suspension, and most write routes do not use it, so a suspended tenant could still write through them.

## Decision

- A kernel middleware (`apps/api/src/middleware/suspended.ts`), mounted after `deviceAuth` and before the rate limits, refuses POST/PUT/PATCH/DELETE with 402 `ENTITLEMENT_REQUIRED` when the tenant is suspended.
- It skips signed terminal requests (`device` set: sync push, terminal payments, heartbeat), `/v1/billing/`, `/v1/auth/`, the platform prefix, `/v1/tenancy/switch`, and `/v1/tenancy/tenants` (creating another business does not write to the suspended one).
- It runs before any route handler, so before the permission check: a suspended tenant gets 402 where an unpermitted caller would otherwise get 404. This extends ADR 0041 (flag before permission) to suspension.
- The `runCommand` check stays. Billing commands that do not set `allowSuspended` still rely on it.
- The middleware and the module deps share one `createEntitlementStore`, because the store owns the cache.

## Consequences

- Every console write is covered, including routes added later, with no per-route opt-in.
- Any authenticated member of a suspended tenant sees the 402, whatever their permissions. This is tenant state the member can already see on the Billing page.
- A suspended-tenant write costs one cached entitlement lookup before the handler.

## Considered options

- Check only in `runCommand`: rejected, 149 of about 226 write routes bypass it.
- Check after permission: rejected, it needs a hook in every route, which is the gap this fixes.
