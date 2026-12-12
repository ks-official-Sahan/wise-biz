# 0032. Payments module and the simulator gateway (P2-08)

Status: Accepted
Date: 2026-12-12

## Context

P2-08 adds online payments: dynamic QR at the till, hosted card checkout on the storefront, payment links, refunds,
FX tender and settlement reconciliation. No provider has been picked for a launch country yet, and real gateways need
merchant accounts and credentials. The card-terminal adapters in `@wise-biz/payments-adapters` (P1-05) cover
card-present payments only; there is no server-side record of an online payment and no webhook endpoint.

## Decision

1. **New module `modules/payments`.** It owns `payments.intents`, `payments.events` (append-only: wb_app may only
   INSERT and SELECT), `payments.refunds` and `payments.gateway_events` (webhook dedupe). Every row carries
   `tenant_id`; RLS is forced; ids are UUIDv7. Other modules reach it only through its ports and events, so it can be
   extracted as a service.
2. **Simulator first.** The first gateway is `simulator`, in `packages/payments-adapters/src/simulator/`. It runs the
   same flows as a real gateway: create, hosted approve/decline page, QR payload, signed webhooks, cancel, partial and
   full refunds. Signatures are HMAC-SHA256 with WebCrypto, so the package stays universal. The API mounts the
   simulator only when `PAYMENTS_SIMULATOR_SECRET` is set; `assertProductionEnv` refuses that variable in
   production. A real provider is one more folder that implements `GatewayAdapter`. Core code does not change.
3. **Webhooks.** `POST /v1/payments/webhooks/{provider}` has no session and no tenant header. The handler verifies
   the signature over the raw bytes first, in constant time, and parses only after that. The tenant comes from the
   intent row, never from the body. A SECURITY DEFINER lookup by `(provider, provider_ref)` returns it, as
   `storefront.tenant_by_host` does. In one tenant transaction the handler:
   - inserts `(provider, event_id)` into `gateway_events`;
   - applies the guarded state change;
   - writes the payment event, audit and outbox rows.

   A duplicate event id answers 200 and changes nothing. A bad signature answers 400 with no detail. A provider ref
   that no intent holds yet answers 503 with `retry-after`, so the gateway redelivers and no capture is lost.
4. **State machine.** `created → pending → succeeded | failed | canceled`. The three end states are final.
   - **Late success:** a success that arrives after cancel, fail or timeout does not change the state. It records a
     `late_capture` event and queues a full refund.
   - **Amount mismatch:** a success whose amount or currency differs from the intent marks the intent failed and
     queues a refund.

   The guard is a single conditional `UPDATE ... WHERE state IN (...)`, so two racing webhooks cannot both capture.
5. **Refunds are queued, then executed.** A refund row starts `pending`. The worker job `payments-refunds` calls the
   gateway with the refund id as the idempotency key and marks the row `succeeded` or `failed`. There are no network
   calls inside a database transaction. `intents.refunded_minor` is a projection: it changes only under the intent's
   row lock, and the CHECK `refunded_minor <= amount_minor` holds it. A failed refund returns its amount. A refund
   whose gateway call keeps erroring is retried 10 times, then stays `pending` with its amount reserved, off the
   scan, for reconciliation (P2-08d): the gateway may still hold it, so releasing it could refund twice.
6. **Orders.** When an intent for an order succeeds, payments records the order payment through an orders port in the
   same transaction (`method` card for hosted card, transfer for QR, `reference` is the intent id). If the order no
   longer accepts the payment (cancelled, or already paid in full), the intent still succeeds and the money is
   refunded (`order_closed`). The order is never overpaid.
7. **Timeout.** Intents carry `expires_at` (15 minutes by default). The worker job `payments-expiry` cancels expired
   pending intents at the gateway, then marks them `canceled`. If a success arrives afterwards, rule 4 applies.
8. **Card data.** Only the gateway reference, brand, last4 and auth code are stored. The hosted page belongs to the
   gateway (SAQ A). Webhook payloads in `payments.events` drop every field that is not in an allow-list.

9. **Process topology of the simulator.** The simulator keeps its state in memory, so it lives in one process: the
   API. The payments module mounts its HTTP surface at `/v1/payments/sim/*` only when the API passes it a `sandbox`
   handler, which happens only when `PAYMENTS_SIMULATOR_SECRET` and `PAYMENTS_SIMULATOR_API_URL` are both set. The
   workers reach the same simulator through `createSimulatorClient` over HTTP at that URL. Each request carries an
   HMAC of method, route and body with a timestamp (300 s window), checked in constant time. These calls send no
   cookie, so the origin guard does not apply. Tests use the in-process simulator.
10. **Settlement reconciliation (P2-08d).** A gateway may offer `settlements(from, to)`, which returns lines (capture or
   refund) with the gateway line id, provider ref, our reference and the amount. The worker job `payments-settlement`
   (hourly) imports the previous UTC day. The gateway account is platform-wide, so lines are routed to tenants by
   provider ref through `payments.tenants_for_refs` (SECURITY DEFINER, at most 1000 refs a call). A line that no intent
   holds is counted and logged, never stored. Report lines are untrusted: a line with a bad kind, an empty or over-long
   id or ref, an amount that is not a positive integer, a currency that is not three capital letters, or an invalid
   date is dropped and counted before routing. Tenants with captures or refunds in the day but no line are found
   through `payments.tenants_to_settle` (SECURITY DEFINER, tenant ids only, range at most two days), so `wb_worker`
   has no cross-tenant read of intents or refunds. Definer functions resolve `pg_catalog` first. `wb_app` may update
   only the intent columns the app writes, never the settlement projections. Each tenant is reconciled in its own
   transaction:
   - lines are stored once (`UNIQUE (provider, line_id)`), so a re-run changes nothing. A line id already held by
     another tenant is dropped from this tenant's sums, flagged and logged;
   - `intents.settled_minor` is the sum of the intent's capture lines;
   - matching is by reference, never by date. Captures are compared with `captured_minor` and the captured currency.
     Refunds match our refund id, then the gateway refund ref;
   - a `pending` refund (retries exhausted) that the gateway did perform is finished as `succeeded`;
   - everything else opens one `recon_issues` row per (kind, subject): `missing_capture`, `missing_refund`,
     `unexpected_capture`, `unexpected_refund`, `amount_mismatch` or `refund_state_mismatch`. A `missing_*` issue
     closes itself when a later report settles the subject.

   Reconciliation never changes amounts and never releases a reserved refund. People resolve issues with a note
   (`payments:refund`), which emits `payments.recon_issue.resolved@v1`. `GET /v1/payments/reconciliation/days/{day}` is the daily report.

## Consequences

- Payment flows can be built and tested end to end without credentials. Going live needs one adapter and a secret per
  provider.
- Late success and order-closed cases move money back automatically. The cost is one extra refund at the gateway
  instead of a manual task.
- The refund worker adds a delay of a few seconds before a refund shows `succeeded`.
- The simulator HTML page is served by the API in development only. Production has no route to it.
- A gateway that settles on T+1 opens `missing_*` issues for the previous day's late captures. These issues close
  themselves on the next run that sees the line. A provider that settles later than that needs its own lag setting.
