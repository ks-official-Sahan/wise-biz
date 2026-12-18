# Runbook: Kafka staging soak and production cutover

This runbook moves the event bus from `EVENT_BUS=pg` (the default) to `EVENT_BUS=kafka`. Provider: ADR 0048. Adapter: ADR 0043. Topic provisioning: ADR 0044. Native binary in images: ADR 0045.

**The production switch (part 4) is blocked until the P1-16 gate passes** (`docs/prompts/PROGRESS.md`). Parts 1–3 run on staging only.

## How the bus switch works (read first)

- `EVENT_BUS` is read only by the workers (`apps/workers/src/bus.ts`). The API always writes the outbox in the use-case transaction. The relay claims outbox rows and publishes them to the configured bus. Nothing changes for the API.
- `EVENT_BUS` takes one value per worker. There is no shadow mode that publishes to both buses. "Dual-run" here means the same load, on the same build, measured first on `pg` (baseline), then on `kafka`.
- Never run one worker on `pg` and another on `kafka` against the same database. Each outbox row would go to whichever relay claims it, so one consumer group would see only part of the stream.
- Consumers dedupe by `(consumer, tenant_id, event_id)` in `infra.processed_events`, whatever the bus. An event delivered twice across a switch runs its handler once.
- The pg bus delivers when the relay publishes. A row marked published under `kafka` is never delivered again by the pg bus, so switching back to `pg` needs the reset in Rollback.
- The relay and the consumers run in one worker process, and there is no switch that pauses only the relay. Under live traffic, Kafka consumer lag never stays at zero while the workers run.
- On every switch, stop the old workers before the new ones start. Overlapping instances on different buses split the stream.
- A new Kafka consumer group starts from the earliest offset (`fromBeginning: true`), so no record produced before the consumers first start is skipped.

## 1. Provision the cluster and topics

1. Create the cluster at the provider (ADR 0048) in the region nearest the database. Create one SASL user (SCRAM-SHA-256 or SCRAM-SHA-512) per environment. Keep the passwords in the secret store, never in a file in the repository.
2. Provision topics from a trusted machine. The command prints topic names and counts, never credentials:

   ```bash
   KAFKA_BROKERS=<host:port,...> KAFKA_TLS=true \
   KAFKA_SASL_MECHANISM=scram-sha-256 KAFKA_SASL_USERNAME=<user> KAFKA_SASL_PASSWORD=<secret> \
   KAFKA_REPLICATION_FACTOR=3 \
   pnpm -F @wise-biz/events topics:provision
   ```

   - Expect 40 topics (20 base plus 20 `.dlq`) and 438 partitions.
   - Re-running is safe. It creates missing topics, adds partitions and aligns retention. It never lowers partitions. A `cleanup.policy` change needs `--force` (ADR 0044).
   - Leave `KAFKA_REPLICATION_FACTOR` unset if the provider fixes it.
3. Check: `apps/workers/test/topics.test.ts` guards the topology in CI. On the cluster, list topics in the provider console and compare the count with the expected 40.

## 2. Staging soak (acceptance: 24 h at 2× pilot traffic, consumer lag p95 < 5 s)

### Prerequisites (open; the owner provides or approves each)

- [ ] **Pilot traffic number.** No document defines it. Proposal: the P2 exit pilot (5 branches, Growth plan) at peak, as sales per second and events per second. The soak runs at 2× that. Record the number here before starting.
- [ ] **Load generator.** `pnpm load:template` predates real authentication (it used `API_DEV_AUTH`, removed in P0-08a), so it no longer works. Dev authentication must never be enabled on staging. Build the soak load from signed device requests, like the k6 sync-burst follow-up in PROGRESS (P1-06), or replay recorded sales through the sync endpoint.
- [ ] **Staging capacity.** Staging today is Render free (512 MB, API and workers in one container). It cannot hold 2× pilot traffic for 24 h. Run the soak on a paid instance, or run the workers as their own service for the soak.
- [ ] **Metrics sink.** The alert rules in `infra/observability/alerts/event-bus.rules.yml` need a Prometheus-compatible backend that scrapes or receives the workers' OTel metrics.

### Steps

1. **Baseline on pg.** Deploy the release candidate with `EVENT_BUS=pg`. Run the load at 2× pilot traffic for 1 h. Record relay lag (`wb_relay_lag_seconds`), handle latency, open dead letters and API p95.
2. **Switch staging to Kafka.** Stop the load and wait until relay lag is zero. Stop the workers. Set `EVENT_BUS=kafka`, `KAFKA_BROKERS`, `KAFKA_TLS=true` and the `KAFKA_SASL_*` values. Redeploy the workers. Check in the logs that consumers start, with no repeating "bus start failed; retrying".
3. **Soak.** Run the same load for 24 h. Watch:
   - `WbConsumerLagP95High`: consumer lag p95 > 5 s for any consumer. This is the acceptance target.
   - `WbRelayLagHigh`: oldest unpublished outbox row > 30 s.
   - `WbDeadLetterGrowth`: open dead letters grew over 15 min. Triage them at `/platform/dead-letters` in the console.
   - Worker memory, and broker throughput and partition charges at the provider.
4. **Fault drills during the soak:** restart one worker; restart all workers; block the broker for 2 min, then restore it; the rollback in part 3, including its step 4, and back. Expected each time: no lost events, no double effects. Relay claims are refunded during a broker outage. Target: lag back under 5 s within 10 min of recovery. Spot-check a few sale ids end to end: the sale, its stock movements and the loyalty ledger.
5. **Pass or fail.** Pass only if consumer lag p95 stays under 5 s for the whole 24 h, relay lag stays under 30 s, dead letters do not grow and every drill passes. Otherwise fix, then restart the 24 h.

### Results (fill in)

| Field | Value |
|---|---|
| Date, build commit | |
| Load (events/s, sales/s) and its source | |
| Consumer lag p95 / max | |
| Relay lag max | |
| Dead letters opened / resolved | |
| Drills and outcomes | |
| Provider cost for the 24 h | |
| Verdict | |

Copy the verdict into the P2-01 row of `docs/prompts/PROGRESS.md` and onto issue #41.

## 3. Rollback (staging or production)

Selling continues during a rollback: the API writes the outbox even while the workers are stopped.

1. Stop all workers. In a drill, stop the load first.
2. Pick the reset window start.
   - Kafka reachable: in the provider console, read the committed offset of every consumer group on every partition. Take the timestamp of the oldest record that some group has not consumed yet.
   - Kafka unreachable: use the time the cluster went bad, or the cutover time if unsure.
   - Subtract 5 minutes as a margin. A wider window is safe: consumers skip events already recorded in `infra.processed_events`.
   - Published rows are pruned after 7 days, so the window must start less than 7 days ago.
3. In one reviewed transaction, as the worker role `wb_worker` (it may update these columns across all tenants), run:

   ```sql
   update infra.outbox
      set published_at = null, claimed_until = null, claimed_by = null, attempts = 0
    where published_at >= '<window start>' and quarantined_at is null;
   ```

   Do not run it as the migrator: forced RLS limits that role to one tenant per transaction.
4. Set `EVENT_BUS=pg`. Start the workers. The relay republishes oldest first, keeping per-key order. Each handler runs once per event.
5. Drill this on staging during the soak. Record the incident with the window used and the row count.

## 4. Production cutover (blocked until P1-16 passes)

Gate checklist, all required:

- [ ] P1-16 gate is ✅ in `docs/prompts/PROGRESS.md`.
- [ ] ADR 0048 is Accepted by the owner, with the cost confirmed.
- [ ] The staging soak passed, with results recorded above.
- [ ] CI built the worker image with the native binding (ADR 0045).
- [ ] Alerts are wired to a paging channel.

Steps:

1. Provision the production cluster and topics (part 1) with replication factor 3.
2. Pick a low-traffic window. Announce it.
3. Stop the workers. Set the Kafka variables and `EVENT_BUS=kafka`, then start the workers. Rows the pg bus already published were delivered on publish; the rest go to Kafka. `assertProductionEnv` refuses to start without brokers, TLS and SASL.
4. Watch for 1 h: consumer lag p95 < 5 s, relay lag < 30 s, no dead-letter growth. Spot-check new sales end to end.
5. If any check fails, roll back (part 3).
6. Record the date, commit and observations in PROGRESS and close #41.
