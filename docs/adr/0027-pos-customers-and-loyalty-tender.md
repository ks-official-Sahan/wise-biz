# 0027. POS customer attach and the loyalty tender

Status: accepted
Date: 2026-12-09

## Context

P2-05c brings customers and loyalty to the till. The constraints that apply:

- The checkout hot path never waits on the network (AGENTS.md rule 4).
- Customer phone and email are PII. They are encrypted, and lookups use a per-tenant keyed hash (ADR 0026, P2-05a).
- The terminal has no way to run an online command. `runCommand` needs a signed-in user. Terminals sign every request
  (RFC 9421) and send their writes as sync commands (`POST /v1/sync/commands`).
- Loyalty already settles a sale's `loyalty` tender after the sale, through `settleLoyaltyTender`. It takes debt plus a
  flag when no online redemption exists (ADR 0026).

## Decision

1. **No PII on the device beyond what the operator typed.**
   - A new sync dataset `loyalty` (scope `all`) carries two entities, both made only of ids and integers:
     - `settings`: enabled, currency, point value, offline cap bps and max, pending TTL, version.
     - `account`: one per customer, with customerId, balance and accountVersion. The tier is left out: the till needs
       only the balance to enforce the cap.
   - Rows come from the loyalty events, which carry `balanceAfter` and `accountVersion`. A new event,
     `loyalty.settings.updated` v1, carries the settings. Before this, a settings change emitted no event.
   - Customer names, phones and emails are never synced.
   - The POS keeps "recent customers" as a device-local list, filled only by that device's own lookups, attaches and
     quick creates.
2. **Attach without a network.**
   - A loyalty card or QR code encodes `WBC1:<customerId>`. Scanning it attaches the customer offline. The `loyalty`
     dataset then gives the balance.
   - Phone or email lookup is online. `POST /v1/customers/lookup` accepts a signed request from an active terminal, with
     the tenant taken from the device. The kernel limits it per device, so one terminal cannot enumerate phone numbers.
   - It returns the customer summary only: id, name, group and timestamps. It never returns phone or email.
3. **Quick create is a sync command.**
   - `create_customer` joins `COMMAND_SCHEMAS`. The device generates the UUIDv7 and queues the command before the sale
     that names the customer, so the sale arrives after the customer exists.
   - The customers module handles the command. It encrypts the fields, writes the audit row (actor: the terminal) and the
     outbox event in the sync transaction.
   - A phone or email that already belongs to another customer does not fail the create, and it does not
     answer with that customer. The till's id still becomes a customer, because queued sales and points
     name it. The clashing field is dropped and `possible_duplicate_of` keeps the other customer's id
     server-side. It is never sent to a terminal; the 05d console merges the pair. Answering with the
     existing customer would make create a lookup that skips the 30/min lookup limit.
   - A terminal has no user id, and `customers.created_by` was `uuid NOT NULL`. Migration 0002 makes `created_by`
     nullable and adds `created_by_terminal uuid`, with a check that exactly one is set. A console create sets
     `created_by`; a terminal create sets `created_by_terminal`. We rejected a sentinel user id: it would fake an actor.
4. **Redemption is a tender, settled after the sale.**
   - The POS adds a `loyalty` tender worth `points × pointValueMinor`, and the sale command carries it.
   - The server debits points through `settleLoyaltyTender` when `sales.sale.completed` arrives.
   - The terminal never calls `POST /v1/loyalty/redemptions`. That route stays for the console and integrations.
5. **The terminal enforces the offline cap, conservatively.**
   - The cap is `offlineCap(bps, maxMinor, pointValueMinor, balance: synced balance, pending: …)`.
   - `pending` is the points of this device's loyalty tenders for the customer that are not yet synced, within
     `pendingTtlMinutes`.
   - The pure function moves to `@wise-biz/contracts`, so server and POS compute the same number.
   - The POS refuses a redemption above the cap, or when loyalty is disabled or the currency differs.

## Consequences

- Two terminals that redeem for the same customer at the same time, each offline, can together exceed the cap. Post-hoc
  debt plus a flag catches this (ADR 0026). Review of flagged redemptions is in the console (05d).
- The `loyalty` dataset is tenant-wide. A tenant with many customers sends every account to every terminal. Upgrade to
  branch-relevant accounts (customers seen at the branch) when the size budget in performance.md is hit.
- A synced balance can be stale. A stale balance is either lower than the real one (the POS is stricter than it needs
  to be) or higher, from earn events not yet pulled the other way (bounded by the cap).
- A phone lookup needs the network. Offline, the operator scans the card or quick-creates the customer.
- The terminal command path still has no operator-level permission check for `create_customer`. Any active terminal
  of the tenant may create customers, the same as it may complete sales.
