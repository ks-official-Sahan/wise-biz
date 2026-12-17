# 0043. Kafka client: @confluentinc/kafka-javascript

Status: Accepted
Date: 2026-12-17

## Context
ADR 0006 puts a `kafka` adapter behind the `EventBus` port. The adapter needs an idempotent producer (`acks=all`), consumer groups with manual control of when an offset is stored, and per-partition ordering. The client runs server-side only (relay and workers). It must never reach `apps/pos`.

## Decision
Use `@confluentinc/kafka-javascript` 1.11.1 (pinned), through its KafkaJS-compatible API (`KafkaJS.Kafka`).

- **License:** MIT. The bundled librdkafka is BSD-2-Clause.
- **Native:** yes. It wraps librdkafka. The prebuilt `.node` binary (about 22 MB, 35 MB unpacked package) is downloaded from the GitHub release at install time (`node-pre-gyp` style); there is no compile step on supported platforms (linux glibc/musl, macOS, x64/arm64).
- **Why not pure JS (`@platformatic/kafka`):** the Confluent client is the maintained, vendor-supported one, and librdkafka gives the idempotent producer, cooperative rebalancing and throughput we need for the relay. The pure-JS client stays the fallback if the native binary blocks a deploy target.
- **pnpm:** the package's install script is allowed in `pnpm-workspace.yaml` (`allowBuilds`), as it only downloads that binary.
- **Runtime image impact:** `infra/docker/service.Dockerfile` installs with `--ignore-scripts`, so the binary is NOT fetched in the image. The Dockerfile must run that package's install script (or copy the binary from the `deps` stage) for any service that imports `@wise-biz/events` with the Kafka bus. `node:24-slim` is glibc, which the prebuilt binary supports. Image grows by about 35 MB for those services only.
- **Boundary:** only `packages/events` depends on it, and only `src/kafka.ts` imports it. Apps import the bus through the port; `apps/pos` has no path to it.

## Behaviour chosen
- Producer: `idempotent: true`, `acks: -1`. `delivered` means the broker acknowledged the record.
- One consumer group per consumer name; offsets auto-commit only after `eachMessage` resolves, so a crash redelivers. The (consumer, event id) dedupe and tenant-scoped transaction are shared with the pg bus (`src/tx.ts`).
- Undecodable records are logged and skipped (no tenant, so no dead letter row can be written).

## Consequences
- Native dependency to track on Node upgrades (ABI-tagged binary).
- Testcontainers: `@testcontainers/redpanda` (MIT, dev only) with the same image tag as `infra/docker/compose.yaml`.
