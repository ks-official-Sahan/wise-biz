# Runbook: Kafka staging soak (issue #41)

The 24 h soak that gates the Kafka switch. Provider: ADR 0048 (Redpanda Cloud Serverless). The switch steps (dual run, rollback, cutover) are in `docs/runbooks/kafka-cutover.md`; this runbook is the measurement around them. Production stays on `EVENT_BUS=pg` until this soak passes and P1-16 lands.

**Load:** 100 events/s sustained for 24 h, plus a 300 events/s burst for 5 minutes at the start of every hour. Owner decision on #41.

## Pass criteria

All must hold over the whole window:

1. Consumer lag p95 < 5 s for every consumer group (`scripts/kafka-lag-sampler.mts --report`, the `lag` lines).
2. Correctness: for every consumer group, events consumed equal outbox rows published in the window (the `count` lines).
3. Relay lag stays under 30 s (`WbRelayLagHigh` never fires), dead letters do not grow (`WbDeadLetterGrowth` never fires), and the fault drills in `kafka-cutover.md` part 2, step 4 pass.

The report exits 0 only when 1 and 2 hold. Exit 1 is a fail; exit 2 is a usage or connection error.

## 1. Provision

### Owner provides

| Item | Where it goes | Notes |
|---|---|---|
| VPS with SSH access, Docker, `infra/docker/compose.prod.yaml` | the soak host | Production-shaped. Run the API and workers there. |
| `EVENT_BUS=kafka` for the workers | the VPS env file used by compose | `compose.prod.yaml` does not set it: set it in the env file, then check the worker log for the consumer start line. |
| Redpanda Serverless staging cluster | the cluster | Region nearest the database (ADR 0048). Create one SASL user per environment. |
| Topics | run `topics:provision` from a trusted machine | 40 topics, 438 partitions (`kafka-cutover.md` part 1). |

### Secrets (environment only, never in a file, a commit or a log)

| Name | Used by | Value |
|---|---|---|
| `KAFKA_BROKERS` | workers, sampler | `host:port,...` from the cluster |
| `KAFKA_TLS` | workers, sampler | `true` |
| `KAFKA_SASL_MECHANISM` | workers, sampler | `scram-sha-256` or `scram-sha-512` |
| `KAFKA_SASL_USERNAME`, `KAFKA_SASL_PASSWORD` | workers, sampler | the staging SASL user |
| `DATABASE_WORKER_URL` | sampler report | `wb_worker` connection string |
| `SOAK_BASE_URL` | k6 | the staging API origin, for example `https://api.staging.example` |
| `SOAK_SIGN_URL` | k6 | the soak signer (see 2) |
| `SENTRY_ENVIRONMENT` | seed, signer | `staging` |
| device keys for the soak devices | the signer only | never given to k6 or to the sampler |

Dev authentication must never be on in staging.

## 2. The load tenant and signer

k6 cannot sign Ed25519 requests, and a device's hash chain must stay sequential. So `infra/load/kafka-soak.js` calls a signer: `POST {SOAK_SIGN_URL}/sign` with `{"vu","iter","acked"}`, answered with `{"headers","body"}`. The body is one `sync/commands` batch with one `complete_sale` command (2 units at LKR 5.00 plus 10% tax, cash) for the VU's device. The headers are the RFC 9421 signature headers. VU n uses device n. With `"acked": false` the signer signs the last command again, so a lost answer leaves no gap in the chain.

**Staging guard.** Both tools exit unless `SENTRY_ENVIRONMENT=staging`. `NODE_ENV` cannot be used: it is `production` on staging too. Never set `SENTRY_ENVIRONMENT=staging` on a production host.

Both run from a repository checkout with `pnpm i` done and Node 24 or later.

### Seed (once per soak)

```bash
SENTRY_ENVIRONMENT=staging DATABASE_URL=<wb_app url> DATABASE_WORKER_URL=<wb_worker url> \
pnpm load:soak-seed --out /var/lib/wb/soak/keys.json --devices 300
```

It creates a new tenant: one branch per 5 devices, the devices with an open shift each, a price list with 50 variants, and 100000000 units of each variant per branch (ledger movements). Options: `--devices-per-branch` (5), `--variants` (50). `--devices` must be at least `SOAK_DEVICES`.

The keys file holds the device secret keys (mode 0600). Do not copy it to the k6 host, and delete it after the soak. The command refuses an existing file. A failed run leaves a partial tenant: run it again with a new path.

The seed also writes outbox rows (stock receipts, shift opens). Let the relay drain them before the report window starts.

### Signer

```bash
SENTRY_ENVIRONMENT=staging pnpm load:soak-signer --keys /var/lib/wb/soak/keys.json
```

It listens on `127.0.0.1:9099` (`--host`, `--port`). `/sign` has no authentication, so leave it on the loopback and reach it from the k6 host with a tunnel: `ssh -L 9099:127.0.0.1:9099 <signer host>`.

The signer writes each device's chain head to `keys.json.state/` before it answers, so it can be restarted. Keep that directory with the keys file. Run only one signer per keys file. Keep the host clock in NTP sync: a signature older than 300 s is refused.

The API limits `sync/commands` to 120 requests per minute per device: check the smoke run for 429 answers on `sync_commands`, and seed more devices if there are any.

## 3. Dual run (baseline on pg, then kafka)

Follow `kafka-cutover.md` part 2, steps 1 and 2, with the same build and the same load:

1. Run on `EVENT_BUS=pg` for 1 h at the same rate. Record relay lag, API p95 and dead letters as the baseline.
2. Stop the load, wait for relay lag zero, stop the workers, set `EVENT_BUS=kafka` and the `KAFKA_*` values, start the workers. The worker log must show consumers starting, with no repeating `bus start failed; retrying`.

## 4. Start the sampler and the load

Run the sampler on a machine that can reach the brokers and the worker database, under `tmux` or a systemd unit. Start it first, so the window has no gap.

```bash
KAFKA_BROKERS=<host:port,...> KAFKA_TLS=true KAFKA_SASL_MECHANISM=scram-sha-256 \
KAFKA_SASL_USERNAME=<user> KAFKA_SASL_PASSWORD=<secret> \
node scripts/kafka-lag-sampler.mts --out /var/lib/wb/soak/lag.csv --interval 10
```

It appends one row per group, topic and partition every 10 s: `ts,group,topic,partition,lag_s,lag_messages`. Keep the header line; the report reads it.

Then the load, on a separate host (the k6 host):

```bash
SOAK_BASE_URL=https://api.staging.example SOAK_SIGN_URL=http://127.0.0.1:9099 \
SOAK_EVENTS_PER_SALE=<measured> k6 run infra/load/kafka-soak.js
```

Record the start and end times in UTC. Those are the report window.

Knobs (all optional): `SOAK_DURATION_S` (default 86400), `SOAK_SUSTAINED_EVENTS_PER_S` (100), `SOAK_BURST_EVENTS_PER_S` (300), `SOAK_BURST_EVERY_S` (3600), `SOAK_BURST_LEN_S` (300), `SOAK_BURST_OFFSET_S` (0), `SOAK_DEVICES` (300, one VU per device), `SOAK_P95_MS` (1000, a placeholder budget to confirm against `docs/architecture/performance.md`).

`SOAK_EVENTS_PER_SALE` converts events/s to sales/s. Use the real figure from the smoke run: outbox rows inserted divided by sales completed in the same minutes. Default 4 is an estimate.

Smoke first, with the same commands: `SOAK_DURATION_S=120 SOAK_BURST_EVERY_S=60 SOAK_BURST_LEN_S=20`. Run the report on its window before the 24 h run.

## 5. The 24 h soak

Watch while it runs:

- Redpanda Cloud lag graphs (cross-check the sampler's `lag` numbers).
- `WbConsumerLagP95High` (lag p95 > 5 s), `WbRelayLagHigh`, `WbDeadLetterGrowth` (`infra/observability/alerts/event-bus.rules.yml`).
- Worker memory, broker throughput and the partition charge at the provider.
- k6 `dropped_iterations`. A non-zero count means the generator fell behind: the run does not prove the target rate.

Run the drills from `kafka-cutover.md` part 2, step 4 during the window, and note their times.

## 6. Read the result

Stop the sampler (SIGINT) and let k6 finish. Wait until the sampler's last rows show lag zero, then:

```bash
DATABASE_WORKER_URL=<wb_worker url> node scripts/kafka-lag-sampler.mts \
  --report /var/lib/wb/soak/lag.csv --from <start UTC> --to <end UTC> --grace 120
```

Output: one `lag` line and one `count` line per consumer group, then `SOAK PASS` or `SOAK FAIL`. The `--grace` seconds let events published near the end be consumed after the window; the published count stops at `--to`.

Fill the results table in part 2 of `kafka-cutover.md` (date and commit, load, lag p95 and max, relay lag max, dead letters, drills, provider cost, verdict). Copy the verdict to #41 and to `docs/prompts/PROGRESS.md`.

## 7. Rollback

Use `kafka-cutover.md` part 3 (stop the workers, reset the published window in the reviewed transaction, `EVENT_BUS=pg`, start the workers). Selling continues during a rollback.

## 8. Production cutover

Blocked until P1-16 passes. Follow `kafka-cutover.md` part 4 exactly. This soak is one of its gate items.

## Known limits

- **Lag resolution.** `lag_s` comes from ListOffsets probes at 1, 2, 5, 10, 30, 60, 120, 300 and 600 s. It is a lower bound at the probe points. A lag of 4 s reads as 2 s; a lag of 5 s or more reads as 5 s or more. The 5 s threshold is exact.
- **Counts assume each group reads every event on its topics.** The check compares consumed events with all published events on the topics the group read (from the CSV). A consumer that filters by event type inside a topic will show a `FAIL count` line. Review it by hand before deciding; do not change the threshold.
- **Tenant scope.** The sampler's queries run as `wb_worker` across tenants, by design: the bus is shared. Counts are grouped by `tenant_id` in SQL and summed per consumer only for the report.
- **Unit test.** `packages/events/test/kafka-lag-sampler.test.ts` covers the p95, lag and compare logic. Run it from the repository root: `packages/events/node_modules/.bin/vitest run packages/events/test/kafka-lag-sampler.test.ts`. The events package's vitest setup starts Testcontainers, so `pnpm -F @wise-biz/events test` needs Docker.
- **Not verified without staging.** The k6 schedule (96 stages for 24 h, checked with stubs), the sampler against a live cluster, the consumer group names and the processed-events counts on a real run. Also not run: the k6 script with the signer, the success path of the seed and signer commands against staging, and the workers on the seeded tenant (its variants have no catalog rows, and its devices were not enrolled; watch dead letters and device status in the smoke).
