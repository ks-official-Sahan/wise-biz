# 0047. Dead-letter replay runs the consumer in-process

Status: Accepted
Date: 2026-12-18

## Context
Issue #22 says: "On Kafka it goes through a replay path that targets that consumer group only." A replay must reach one consumer, not every consumer of the event.

## Decision
Replay does not touch Kafka. Staff mark a dead letter (`replay_requested_at`); the worker job `infra-dead-letter-replay` rebuilds the `EventMessage` from the stored envelope and runs only the named consumer through the shared `deliverInTx`. This deviates from the text of #22.

Why:
- Bus-independent: the same path works on the pg bus, the memory bus and Kafka, so behaviour is tested once.
- Dedupe: `processed_events` makes a repeat or a double claim a no-op, the same guarantee as a live delivery.
- No group offset surgery: resetting or seeking a consumer group's offsets would re-run every record after the target for that group, and needs coordination with live members. Re-producing to the topic would fan out to every group.

## Consequences
- Nothing is produced to the event topic on replay; the `.dlq` topic is an ops copy only, not the replay source. The table row is the source.
- A consumer the worker does not run drops the request and leaves the row open.
- Replay of old events shows large consumer lag (ADR 0046).
