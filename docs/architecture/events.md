# Events, outbox, Kafka

## Flow

```
use case tx ──► outbox (same DB tx) ──► relay ──► Kafka topic ──► consumers ──► projections / side effects
```

- **Outbox** table per database: `outbox(id uuid, tenant_id, topic, key, type, version, payload jsonb, headers jsonb, created_at, published_at)`.
- **Relay** (`apps/workers`): claims up to 500 unpublished rows with a **lease** (`claimed_until`, short tx, `for update skip locked`), publishes with no transaction open, then marks only delivered rows `published_at`. Failed rows release their lease; rows past `max_attempts` are quarantined; published rows are pruned. Multiple relay replicas are safe (per-key ordering across replicas comes with the Kafka adapter). Postgres logical decoding (Debezium) is the upgrade path at high volume.
- Delivery is **at-least-once**. Every consumer is idempotent: `processed_events(consumer, event_id)` unique, inserted in the consumer's own transaction.
- Dev/test: Redpanda in compose. A `memory` broker adapter runs unit tests. Small self-hosted installs can run with `pg` broker (consumers poll outbox) — same interface (`@wise-biz/contracts` `EventBus` port).

## Envelope (CloudEvents-compatible)

```json
{
  "id": "0192f8c6-…",            // UUIDv7
  "type": "sales.sale.completed",
  "version": 1,
  "source": "api/sales",
  "tenantId": "…",
  "branchId": "…",
  "subject": "sale/0192f8…",
  "time": "2026-10-18T09:21:44.120Z",
  "correlationId": "…",
  "causationId": "…",
  "actor": { "type": "user|device|system|mcp", "id": "…" },
  "data": { }
}
```

Schemas: zod in `@wise-biz/contracts/events`, exported as JSON Schema + AsyncAPI 3 for Django consumers. Breaking change → new `version`; publish both during migration.

## Topics and keys

| Topic | Key | Partitions (start) | Main consumers |
|---|---|---|---|
| `sales` | `tenantId:branchId` | 48 | inventory (after extraction), reporting, loyalty, billing metering, insights, integrations |
| `inventory` | `tenantId:variantId` | 48 | reporting, insights, search, notifications (low stock), storefront cache |
| `catalog` | `tenantId` | 24 | search, sync feed, storefront cache, integrations |
| `pricing` | `tenantId` | 12 | sync feed, storefront cache |
| `customers` | `tenantId:customerId` | 24 | loyalty, search, CRM analytics |
| `loyalty` | `tenantId:customerId` | 24 | POS sync (05c), reporting, notifications |
| `payments` | `tenantId` | 24 | sales (online orders), reporting, reconciliation |
| `orders` | `tenantId` | 24 | notifications, storefront, reporting (stock holds go through the in-process inventory port, not events) |
| `devices` | `tenantId` | 12 | notifications, security monitoring |
| `tenancy`, `billing` | `tenantId` | 6 | entitlements cache, notifications |
| `audit` | `tenantId` | 12 | SIEM export, WORM archive |
| `theming` | `tenantId` | 6 | storefront cache, POS sync |
| `support` | `tenantId` | 6 | notifications |
| `storefront.site` | `tenantId` | 6 | storefront cache, search |
| `reporting` | `tenantId` | 6 | notifications |
| `procurement` | `tenantId` | 6 | inventory, notifications |
| `tenancy.tenant` | `tenantId` | 6 | entitlements cache, notifications |
| `devices.device` | `tenantId` | 12 | notifications, security monitoring |
| `audit.export` | `tenantId` | 6 | SIEM export |
| `identity` | `tenantId` | 6 | security monitoring |
| `*.dlq` | same | 6 | ops console |

Key choice keeps per-branch or per-entity ordering. Increase partitions before hot tenants appear; never key by a single global value. Partition counts only ever rise: provisioning refuses to lower one, with or without a flag, because Kafka cannot shrink a topic. Pick the starting count with that in mind.

## Consumer rules

1. Idempotent by `event.id`.
2. Retry with backoff 3 times, then dead-letter topic with error; DLQ viewer + replay in platform console.
3. Projection consumers can be **rebuilt** from offset 0 (topic retention for `sales`, `inventory`: 30 days + compacted snapshots; long-term rebuild from Postgres).
4. No consumer calls back synchronously into the producer for data it could carry in the event. Events are fat enough for consumers (line items included in `sales.sale.completed`).
5. Batch writes in consumers (`insert … values (…),(…)`), commit offsets after DB commit.

## Core event list (P1)

`identity.user.created`, `tenancy.branch.created`, `devices.device.enrolled`, `devices.device.approved`, `devices.device.revoked`, `devices.heartbeat.missed`, `reporting.export.ready`, `reporting.digest.ready`, `catalog.variant.upserted`, `catalog.variant.archived`, `catalog.barcode_rules.updated` (the whole in-store label layout list and its version), `pricing.price_list.upserted`, `pricing.price.changed`, `pricing.tax_region.upserted`, `pricing.fee.upserted`, `pricing.promotion.published`, `pricing.promotion.archived`, `pricing.fx_rate.recorded`, `inventory.movement.recorded`, `inventory.balance.low`, `inventory.balance.negative`, `inventory.batch.received`, `inventory.batch.updated`, `inventory.batch.expiring`, `sales.sale.completed`, `sales.sale.voided`, `sales.return.completed`, `sales.shift.opened`, `sales.shift.closed`, `sales.override.approved`, `payments.intent.succeeded`, `payments.refund.succeeded`, `payments.settlement.reconciled`, `customers.customer.created`, `customers.customer.updated`, `customers.customer.merged`, `customers.customer.erased`, `customers.consent.recorded`, `customers.group.upserted`, `theming.theme.published`, and the loyalty events below.

### Loyalty events (P2-05b, topic `loyalty`, all `@v1`)

Fat payloads of ids and integers only (no PII, no free text). Every one carries `balanceAfter` and `accountVersion` so a consumer (POS sync, 05c) never calls back. Objects are strict: an extra key is a contract break. Contracts live in `@wise-biz/contracts` (`packages/contracts/src/loyalty/events.ts`).

| Event | When |
|---|---|
| `loyalty.points.earned` | A completed sale with a customer earned points (spend rate times the tier multiplier) |
| `loyalty.points.redeemed` | An online redemption, or a sale's loyalty tender settled after the fact (`mode`, `flags`) |
| `loyalty.points.reversed` | A void or return took earned points back, or a voided or abandoned redemption was restored |
| `loyalty.points.expired` | The expiry sweep wrote an `expire` row |
| `loyalty.points.adjusted` | A manager adjustment (`POST /v1/loyalty/adjustments`; the reason is in the audit row only), or change kept as points on a sale (ledger kind `roundup`, ADR 0037) |
| `loyalty.tier.changed` | `lifetime_earned` crossed a tier threshold, up or down |
| `loyalty.redemption.flagged` | A post-hoc settlement was recorded with `over_cap`, `insufficient_balance`, `account_closed`, `tender_mismatch`, `currency_mismatch` or `no_customer` (a loyalty tender on a sale with no customer: `customerId` is null, nobody debited) |
| `loyalty.redemption.resolved` | A manager closed a flagged redemption (`POST /v1/loyalty/redemptions/{id}/resolve`, `loyalty:adjust`). Moves no points; the note is in the audit row only |

Consumed by pricing (consumer `pricing.coupon-uses`): `sales.sale.completed` (increments `coupons.uses` per code, never past `max_uses`) and `sales.sale.voided` (gives each use back, never below 0; `coupons` field added to the void payload, default `[]`). A return keeps the use.

Consumed by loyalty (consumer `loyalty.earn`): `sales.sale.completed`, `sales.sale.voided`, `sales.return.completed`, `customers.customer.erased`, `customers.customer.merged` (moves the source's balance and lifetime to the target with `merge_out` / `merge_in` ledger rows and records an alias; the two accounts each get a `loyalty.points.adjusted`).

### Orders events (P2-06a, topic `orders`, all `@v1`)

Keyed by `tenantId` so a quote's events and the order it became stay in order. Ids, numbers, minor-unit amounts and statuses only (no PII, no free text). Defined in `modules/orders/src/events.ts`.

| Event | When |
|---|---|
| `orders.quote.created` | A quote was priced and saved (`totalMinor`, `validUntil`) |
| `orders.quote.converted` | A sent or accepted quote became an order at its frozen prices |
| `orders.quote.redeemed` | The till sold a sent or accepted quote (`saleId`); the quote is converted (P2-06d) |
| `orders.order.created` | An order was created (channel, kind, fulfilment, branch, location, total) |
| `orders.order.status_changed` | confirm, advance (picking, packed, ready), or a hold expiry moved the order |
| `orders.order.completed` | A paid, ready order completed; its stock hold was committed (stock out) |
| `orders.order.cancelled` | Cancelled by staff or by the expiry sweep; the hold was released, any refund recorded |
| `orders.payment.recorded` | A deposit, installment, balance or refund payment was recorded |

## Dead-letter triage and replay (P2-01e)

Platform staff (`platform_admin`, 404 for anyone else) manage parked events under `/v1/platform/dead-letters` (list, detail, replay, discard). The routes live in `modules/infra`, which owns `infra.dead_letters`, so no module reads another module's table. A dead letter keeps the event envelope (topic, key, type, version, headers, created_at) next to the payload; rows parked before migration 0004 have no envelope and cannot be replayed (discard only).

Replay is bus-independent. The API only marks the row (`replay_requested_at`, `replay_reason`) and audits it. The worker job `infra-dead-letter-replay` (5 s) picks requested rows, rebuilds the `EventMessage`, finds the one consumer named on the row in its own consumer set and runs it through the shared `deliverInTx` (`packages/events/src/tx.ts`): the same dedupe, retries and re-parking as a live delivery. It never publishes, so nothing fans out to other consumers and nothing is re-produced to a Kafka topic. Success = the `processed_events` row exists, then the dead letter becomes `replayed`. A repeat is a no-op through that dedupe. A failure re-parks the row (`open`, new error, request cleared). A consumer the worker does not run drops the request and leaves the row open. With several worker replicas a row can be claimed twice only in a narrow window; dedupe makes that safe.

Replay and discard POSTs need an `Idempotency-Key` header (api-conventions.md). Staff batches span tenants, so the key is stored under the nil tenant scope, per actor; a repeat returns the stored answer with `Idempotency-Replayed: true` and writes no second audit row. Why replay runs in-process: ADR 0047.

Payloads are shown on the detail route only (audited), never listed, never written to audit rows or logs.

## Tracing and metrics (P2-01f)

The outbox row stores the W3C `traceparent` and `tracestate` of the API request span in its headers. The relay carries them onto the Kafka record (the envelope and the record headers), and the consumer continues the trace with its own span, so one trace runs from the request to the handler. The pg and memory buses carry the same headers. Spans and attributes never hold payloads or PII.

Metrics, with bounded labels (consumer or group, never tenant or event id): consumer lag per group, relay lag (age of the oldest unpublished, non-quarantined outbox row), open dead letters per consumer, produce latency and handle latency. Alert rules as code are in `infra/observability/alerts/event-bus.rules.yml`: consumer lag p95 > 5 s, relay lag > 30 s, dead-letter growth over 15 min.

## Realtime fan-out

Consumers publish compact notices to Redis pub/sub `rt:{tenantId}:{channel}` (sync: `all:{dataset}`, and `l:{locationId}` for every location-scoped dataset, ADR 0035); `apps/realtime` forwards to subscribed WS/SSE clients after checking the subscriber's permissions. Dashboards receive increments, not full reloads. Throttle per connection (max 4 msgs/s, coalesce).
