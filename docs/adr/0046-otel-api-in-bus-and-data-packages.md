# 0046. OpenTelemetry API in the bus, data and worker packages

Status: Accepted
Date: 2026-12-18

## Context
P2-01f makes the event bus observable: W3C trace context must travel from the API request through the outbox, the relay and the consumer, and the bus needs produce, handle and lag measurements exported through the existing OpenTelemetry setup. The trace headers are written inside `appendOutbox` (`packages/db`) and the consumer span is opened in `deliver` (`packages/events`), so those packages need the OpenTelemetry API directly. `apps/api` already declares it; `apps/workers` gets its metrics through the same hook.

## Decision
Add `@opentelemetry/api` pinned at `1.9.1` (exact) to `packages/db`, `packages/events` and `apps/workers`. The SDK stays where it was: `startTelemetry` in each app. The packages use the API only (no SDK import), so without an SDK they run on the no-op tracer and meter.

- Licence: Apache-2.0 (checked in `node_modules/.pnpm/@opentelemetry+api@1.9.1`).
- Size: about 2.6 MB unpacked on disk, no runtime dependencies. Already in `pnpm-lock.yaml` through `apps/api`, so no new package enters the lockfile; only importer entries change.
- Trace headers: only `traceparent` and `tracestate` are copied from the active span. `baggage` is not copied.

## Consequences
- The three packages depend on the same pinned API version as `apps/api`; upgrade them together.
- Span attributes carry ids and names only (`wb.consumer`, `wb.event.type`, `wb.event.id`, `wb.tenant_id`), never payload or error text.
- Metric labels are limited to `consumer`, `job` and `op`. Tenant and event ids are never metric labels.
- Consumer lag is time lag (now minus `createdAt`, at delivery start). Dead-letter replays of old events will show large lag; the consumer-lag alert can fire during a replay.
