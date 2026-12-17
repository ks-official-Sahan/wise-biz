# Billing

How a tenant pays wise-biz and what it may use in return. Not the tenant's own sales to its customers: those are the sales and payments contexts.

## Language

### Plans and entitlements

**Plan**:
A named bundle of feature flags and limits a tenant subscribes to (Trial, Starter, Growth, Enterprise, Pay-as-you-go).
_Avoid_: Tier, package, SKU

**Subscription**:
A tenant's current plan, billing mode, period and lifecycle status.
_Avoid_: Account, license

**Billing mode**:
How a subscription is charged: a fixed price per period, or pay-as-you-go per unit used.
_Avoid_: PAYG grant, payment plan

**Pay-as-you-go**:
A billing mode, offered only to tenants a platform admin marks eligible, that charges per unit used (transaction, terminal-day, AI call).
_Avoid_: PAYG grant, metered plan

**Grant**:
A promo or manual exception that turns a feature on or raises a limit for one tenant, for a set time.
_Avoid_: Override, add-on, PAYG grant

**Entitlement token**:
The signed snapshot of a tenant's effective entitlements and subscription status, shipped to devices and valid for 7 days. A terminal that holds no token yet (never synced) cannot open a shift.
_Avoid_: License key, feature flags file

**Terminal-day**:
One terminal that opened at least one shift on one business date of its branch (the branch's local calendar day); the pay-as-you-go unit for terminals.
_Avoid_: Active device day

**Usage counter**:
How much of a metered feature a tenant used in one period.
_Avoid_: Meter, quota row

### Lifecycle

**Trial**:
The first subscription status: full P1 features, 1 branch, 2 terminals, 14 days by default, extendable by a platform admin to 30 days in total.

**Past due**:
A platform invoice is unpaid after its due date; nothing is restricted yet.

**Grace**:
The status after past due, or after a trial ends without a plan: trading carries on, but growth is frozen (no new branches, terminals or users, no new plan features).
_Avoid_: Read-only mode

**Suspended**:
The status after grace: no new shift can open and the console is read-only except the billing page. An open shift is never cut off.
_Avoid_: Locked, disabled, blocked

**Over-limit resource**:
A branch, terminal or membership beyond the plan's limit after a downgrade. The owner picks what stays; the rest is suspended, never deleted.

### Money owed

**Platform invoice**:
The legal tax invoice wise-biz sends a tenant for a subscription period, an upgrade's remaining days, or pay-as-you-go usage.
_Avoid_: Invoice (that is the legal sale document a tenant issues to its customer), bill, statement
