# 0044. Topic provisioning: @platformatic/kafka admin client

Status: Accepted
Date: 2026-12-18

## Context
Topics are provisioned as code from the topology in `docs/architecture/events.md` (P2-01c, #37). Provisioning must read each topic's configuration, raise partition counts, and change `cleanup.policy` only when an explicit flag is given.

The Kafka client chosen in ADR 0043 (`@confluentinc/kafka-javascript` 1.11.1) does not expose these calls on its promise admin API. `describeConfigs` and `incrementalAlterConfigs` are missing. `createPartitions` exists only on the callback-based native admin client. Without config reads, provisioning cannot detect a policy or retention drift, so it cannot refuse one.

## Decision
Use `@platformatic/kafka` 2.22.0 (pinned) for topic provisioning only. ADR 0043 stays in force for the bus: producing and consuming stay on the Confluent client.

- **License:** Apache-2.0. Its transitive dependencies are Apache-2.0 (`@platformatic/wasm-utils`, `@platformatic/dynamic-buffer`) or MIT (`mnemonist`, `scule`, `avsc`, `ajv`, `debug`, `fastq`).
- **Size:** about 4.0 MB unpacked. It is pure JS, with no native binary and no install script.
- **Runtime:** it needs Node ≥22.22 or ≥24.6. The repo requires Node ≥24 and the images use `node:24-slim`.
- **Boundary:** only `packages/events/src/provision.ts` imports it. It runs from the `topics:provision` script at deploy time, never on the hot path, and `apps/pos` has no path to it.

## Topic policy chosen
- Every topic, including each `*.dlq` partner, uses `cleanup.policy=delete`.
- `sales` and `inventory` keep 30 days of retention.
- events.md mentions "compacted snapshots" for those two topics. Compacting the event topics themselves would drop event history per key and break a rebuild from offset 0. Snapshot topics are therefore deferred until a projection needs one, and they will get their own topology rows.
- Partition counts can only rise. Lowering one is always refused, with or without `--force`, because Kafka cannot shrink a topic. A `cleanup.policy` change is refused unless `--force` is given. Retention is aligned to the topology on every run.

## Alternatives rejected
- **Confluent callback admin plus manual config checks:** it still cannot read or alter configs, so drift would go undetected.
- **Moving the bus to `@platformatic/kafka` as well:** this would reopen ADR 0043 and lose librdkafka's producer and rebalancing behaviour. That is out of scope.
- **Shelling out to `rpk` or `kafka-topics.sh`:** this ties deploys to a CLI binary and is harder to test against Testcontainers.

## Consequences
- There are two Kafka clients in `packages/events`. If the Confluent client gains config admin calls, fold provisioning onto it and drop this dependency.
