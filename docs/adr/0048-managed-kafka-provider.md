# 0048. Managed Kafka provider

Status: Accepted 2026-12-25 by the owner. Production stays on EVENT_BUS=pg until the staging soak passes and P1-16 lands (#41).
Date: 2026-12-18

## Context
P2-01 ships the Kafka adapter behind `EVENT_BUS` (ADR 0043, 0044). It needs a managed, Kafka-compatible broker for staging and production. The broker must fit the topology in `packages/events/src/topology.ts`:

- 40 topics: 20 base topics plus one `.dlq` partner each.
- 438 partitions: 318 on the base topics (sales and inventory have 48 each) plus 20 × 6 on the `.dlq` topics. The count only grows, because partitions are never lowered.
- 30-day retention on `sales` and `inventory`. Every other topic uses the broker default. `cleanup.policy=delete` everywhere.
- TLS plus SASL PLAIN or SCRAM. `assertProductionEnv` refuses `EVENT_BUS=kafka` outside dev without them.
- The client is librdkafka through `@confluentinc/kafka-javascript`, with an idempotent producer, `acks=-1` and consumer groups. Topics are created by `topics:provision` through the Kafka admin API, so the provider must allow admin topic creation and config changes.
- The region should be close to the Neon database and the Render service. Both are in Singapore today (`docs/runbooks/free-hosting.md`).
- Local dev and the tests use Redpanda (`pnpm infra:up:kafka`, Testcontainers).

Options checked on 2026-12-18. Prices and limits come from public pages and are not verified against a quote. The owner confirms them before accepting this ADR.

| Option | Fits the topology? | Notes |
|---|---|---|
| Aiven for Apache Kafka, free tier | No | One node, 5 topics × 2 partitions, about 250 kb/s, 3-day fixed retention, region not chosen by the user. |
| Aiven Developer tier (about $35/month) | No | 20 topics, 100 partitions, 1 MB/s, at most 3 days of retention. |
| Aiven Business or Startup plans | Yes | A dedicated cluster. Costs more than the options below at pilot volume. |
| Redpanda Cloud Serverless | Yes, within its partition limit (up to 5,000 on the new tier) | Billed per cluster-hour, plus partitions and throughput. Trial credit (about $100 for 30 days, more through cloud marketplaces) covers the staging soak. Same broker as local dev and the tests. |
| Confluent Cloud Basic or Standard | Likely | Not priced for this ADR. The client library comes from Confluent, but it is not tied to Confluent Cloud. |
| Self-hosted Redpanda on a VM | Yes | Cheapest at scale. Adds patching, disks, TLS certificates and backups to a one-person operation. |

## Decision
Use **Redpanda Cloud Serverless**, in the region nearest the database (Singapore, or the closest one offered), for the staging soak and for production.

- Staging runs the soak on the trial credit.
- Production uses its own cluster, with its own SASL users and a replication factor of 3. Leave `KAFKA_REPLICATION_FACTOR` unset to use the provider default, or set it to 3.
- Pricing is accepted only after the soak, against the measured partition count and throughput.

If the owner rejects Redpanda, the fallback is Confluent Cloud, then an Aiven Business plan. The adapter, the provisioning script and the runbook do not change: they only need brokers, TLS and SASL.

## Consequences
- Dev, test and production run the same broker family, so the Testcontainers contract suite exercises the production protocol surface.
- Serverless billing grows with partitions. The 438 provisioned partitions are part of the cost, not only the traffic. Before production, the owner checks the partition charge at 438, and at the next growth step.
- The staging soak and the cutover follow `docs/runbooks/kafka-cutover.md`. The production switch stays blocked until the P1-16 gate passes.
- Sources:
  - Aiven free tier: https://aiven.io/docs/products/kafka/free-tier/kafka-free-tier and https://aiven.io/free-kafka
  - Aiven Developer tier: https://aiven.io/docs/products/kafka/dev-tier/kafka-dev-tier
  - Aiven pricing: https://aiven.io/pricing/kafka
  - Redpanda Serverless: https://www.redpanda.com/blog/new-redpanda-serverless and https://www.redpanda.com/blog/serverless-standard-deprecation-faq
  - Redpanda billing and pricing: https://docs.redpanda.com/redpanda-cloud/billing/billing/ and https://redpanda.com/pricing
