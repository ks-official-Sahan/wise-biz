import { KafkaJS } from "@confluentinc/kafka-javascript";

import { describeError, safe } from "./deliver.ts";
import { ConsumerRouter } from "./router.ts";
import { dlqTopic } from "./topology.ts";
import { createInTx, deliverInTx } from "./tx.ts";

import type { EventBus } from "./bus.ts";
import type { ConsumerDefinition } from "./consumer.ts";
import type { BackoffOptions } from "./deliver.ts";
import type { BusLogger, EventMessage, EventRef, OnMetric, PublishResult } from "./message.ts";
import type { Pool } from "pg";

export const DEFAULT_KAFKA_HANDLER_TIMEOUT_MS = 30_000;

export type KafkaBusOptions = Readonly<{
  /** Bootstrap servers, `host:port`. */
  brokers: readonly string[];
  /** Topics every consumer group subscribes to; the consumer's event patterns filter within them. */
  topics: readonly string[];
  /** Pool connected as wb_worker (processed-event dedupe, dead letters, handler writes). */
  pool: Pool;
  logger: BusLogger;
  /** Prefix for consumer group ids (`<prefix><consumer.name>`). */
  groupPrefix?: string;
  clientId?: string;
  backoff?: BackoffOptions;
  onMetric?: OnMetric | undefined;
  /** Per (event, consumer) attempt: statement_timeout + hard timer (default 30 s). */
  handlerTimeoutMs?: number;
  /** Partitions of one consumer group handled in parallel (default 4). Order holds within a partition. */
  partitionsConsumedConcurrently?: number;
  /** Wait before a record whose dead-letter parking failed is re-read (default 1000 ms). */
  redeliverDelayMs?: number;
}>;

/** Wire format (record value). Headers ride inside so non-string values survive the round trip. */
type Envelope = Readonly<{
  id: string;
  tenantId: string;
  type: string;
  version: number;
  payload: unknown;
  headers: Readonly<Record<string, unknown>>;
  createdAt: string;
}>;

const encode = (e: EventMessage): string =>
  JSON.stringify({
    id: e.id,
    tenantId: e.tenantId,
    type: e.type,
    version: e.version,
    payload: e.payload,
    headers: e.headers,
    createdAt: e.createdAt.toISOString(),
  } satisfies Envelope);

/** Record headers for non-wb consumers (traceparent etc.): strings as-is, other values as JSON. */
const recordHeaders = (h: Readonly<Record<string, unknown>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(h)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
  );

function decode(topic: string, key: Buffer | null, value: Buffer | null): EventMessage {
  if (!value) throw new Error("empty record value");
  const o = JSON.parse(value.toString("utf8")) as Partial<Envelope>;
  if (
    typeof o.id !== "string" ||
    typeof o.tenantId !== "string" ||
    typeof o.type !== "string" ||
    typeof o.version !== "number" ||
    typeof o.createdAt !== "string"
  )
    throw new Error("malformed event envelope");
  return {
    id: o.id,
    tenantId: o.tenantId,
    topic,
    key: key?.toString("utf8") ?? o.tenantId,
    type: o.type,
    version: o.version,
    payload: o.payload,
    headers: o.headers ?? {},
    createdAt: new Date(o.createdAt),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Kafka bus (Confluent JS client, librdkafka). Producer is idempotent with acks=all; `delivered` = the
 * broker acknowledged the record. One consumer group per consumer name; each record runs in its own
 * tenant-scoped transaction (shared with the pg bus) that dedupes by (consumer, event id). The offset is
 * stored only after the handler returned (committed, or parked as a dead letter), so a crash redelivers
 * and the dedupe makes the redelivery a no-op. Records of one partition are handled in order.
 *
 * Lifecycle: `subscribe` registers; `start()` (also run by `publish`) connects the producer and starts
 * every consumer registered since the last call.
 */
export function createKafkaBus(opts: KafkaBusOptions): EventBus {
  const { logger } = opts;
  const timeoutMs = opts.handlerTimeoutMs ?? DEFAULT_KAFKA_HANDLER_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1)
    throw new Error("createKafkaBus: handlerTimeoutMs must be an integer >= 1");
  if (opts.topics.length === 0) throw new Error("createKafkaBus: topics must not be empty");
  const redeliverDelayMs = opts.redeliverDelayMs ?? 1000;
  const prefix = opts.groupPrefix ?? "";
  const deps = { logger, onMetric: opts.onMetric, backoff: opts.backoff };
  const inTx = createInTx(opts.pool, logger);
  const router = new ConsumerRouter();
  const pending: ConsumerDefinition[] = [];
  const running: KafkaJS.Consumer[] = [];
  const kafka = new KafkaJS.Kafka({
    kafkaJS: { clientId: opts.clientId ?? "wise-biz", brokers: [...opts.brokers] },
  });
  const producer = kafka.producer({ kafkaJS: { idempotent: true, acks: -1 } });
  let producerUp: Promise<void> | undefined;
  let stopped = false;

  const connectProducer = (): Promise<void> => (producerUp ??= producer.connect());

  async function startConsumer(c: ConsumerDefinition): Promise<void> {
    const mine = new ConsumerRouter();
    mine.add(c);
    const consumer = kafka.consumer({
      kafkaJS: {
        groupId: `${prefix}${c.name}`,
        fromBeginning: true,
        autoCommit: true, // commits only offsets stored after eachMessage resolved
        allowAutoTopicCreation: false,
      },
    });
    await consumer.connect();
    await consumer.subscribe({ topics: [...opts.topics] });
    running.push(consumer);
    await consumer.run({
      partitionsConsumedConcurrently: opts.partitionsConsumedConcurrently ?? 4,
      eachMessage: async ({ topic, message }) => {
        let event: EventMessage;
        try {
          event = decode(topic, message.key, message.value);
        } catch (err) {
          // Without a tenant there is no dead-letter row to write; skipping keeps the partition moving.
          safe(() => {
            logger.error(
              { consumer: c.name, topic, offset: message.offset, ...describeError(err) },
              "undecodable record skipped",
            );
          });
          return;
        }
        if (mine.match(event.type, event.version).length === 0) return;
        const r = await deliverInTx(deps, inTx, timeoutMs, c, event, async (error, attempts) => {
          await connectProducer();
          // Same key and bytes as the original record; the table row (committed above) stays the source for replay.
          await producer.send({
            topic: dlqTopic(topic),
            messages: [
              {
                key: event.key,
                value: encode(event),
                headers: {
                  "wb-consumer": c.name,
                  "wb-error": error,
                  "wb-attempts": String(attempts),
                },
              },
            ],
          });
        });
        if (r === "failed") {
          await sleep(redeliverDelayMs);
          throw new Error("dead-letter parking failed; record will be re-read");
        }
      },
    });
  }

  async function run(batch: readonly EventMessage[]): Promise<PublishResult> {
    await connectProducer();
    const byTopic = new Map<string, EventMessage[]>();
    for (const e of batch) {
      const list = byTopic.get(e.topic);
      if (list) list.push(e);
      else byTopic.set(e.topic, [e]);
    }
    const delivered: EventRef[] = [];
    const failed: EventRef[] = [];
    await Promise.all(
      [...byTopic].map(async ([topic, events]) => {
        const refs = events.map((e): EventRef => ({ tenantId: e.tenantId, id: e.id }));
        try {
          await producer.send({
            topic,
            messages: events.map((e) => ({
              key: e.key,
              value: encode(e),
              headers: recordHeaders(e.headers),
            })),
          });
          delivered.push(...refs);
        } catch (err) {
          safe(() => {
            logger.error(
              { topic, count: events.length, ...describeError(err) },
              "kafka publish failed",
            );
          });
          failed.push(...refs);
        }
      }),
    );
    return { delivered, failed };
  }

  async function start(): Promise<void> {
    if (stopped) throw new Error("event bus stopped");
    await connectProducer();
    await Promise.all(pending.splice(0).map(startConsumer));
  }

  return {
    subscribe: (c) => {
      router.add(c);
      pending.push(c);
    },
    publish: async (batch) => {
      if (stopped) throw new Error("event bus stopped");
      await start(); // consumers registered since the last start begin reading before the first send
      return run(batch);
    },
    start,
    stop: async () => {
      stopped = true;
      await Promise.allSettled([
        ...running.splice(0).map((c) => c.disconnect()),
        producerUp ? producer.disconnect() : undefined,
      ]);
    },
  };
}
