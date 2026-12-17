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
/** Bound on one produce (librdkafka `message.timeout.ms`) and on the first connect. Far below the relay lease. */
export const DEFAULT_KAFKA_SEND_TIMEOUT_MS = 15_000;

/** SASL credentials. Secret parameters: passed straight to the client, never logged. */
export type KafkaSasl = Readonly<{
  mechanism: "plain" | "scram-sha-256" | "scram-sha-512";
  username: string;
  password: string;
}>;

/** Test seams at the adapter boundary (crash and outage simulation). A throw simulates the failure. */
export type KafkaFaults = Readonly<{
  /** Before each producer connect attempt. */
  connect?: () => void | Promise<void>;
  /** Before each producer send, per topic. */
  send?: (topic: string) => void | Promise<void>;
  /** After a record's handler tx committed, before its offset is stored (crash between commit and offset). */
  afterHandle?: (event: EventMessage, consumer: string) => void | Promise<void>;
}>;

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
  /** TLS to the brokers. */
  ssl?: boolean;
  sasl?: KafkaSasl;
  /** Produce and first-connect bound (default 15 s). */
  sendTimeoutMs?: number;
  faults?: KafkaFaults;
}>;

/** Errors that mean the record itself is bad; everything else is the broker or the network and is transient. */
const PERMANENT =
  /UNKNOWN_TOPIC|unknown topic|MSG_SIZE_TOO_LARGE|message size too large|INVALID_MSG|invalid message/i;
const isTransient = (err: unknown): boolean =>
  !PERMANENT.test(
    `${(err as { code?: unknown } | null)?.code as string} ${String((err as Error | null)?.message)}`,
  );

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      reject(new Error(`${what} timed out after ${String(ms)} ms`));
    }, ms);
    p.then(resolve, reject).finally(() => {
      clearTimeout(t);
    });
  });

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
  const sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_KAFKA_SEND_TIMEOUT_MS;
  const faults = opts.faults;
  const kafka = new KafkaJS.Kafka({
    kafkaJS: {
      clientId: opts.clientId ?? "wise-biz",
      brokers: [...opts.brokers],
      ...(opts.ssl !== undefined && { ssl: opts.ssl }),
      ...(opts.sasl !== undefined && { sasl: { ...opts.sasl } }),
    },
  });
  const producer = kafka.producer({
    kafkaJS: { idempotent: true, acks: -1 },
    "message.timeout.ms": sendTimeoutMs, // default 300 s would outlive the relay lease
  });
  let producerUp: Promise<void> | undefined;
  let stopped = false;

  // A failed connect is not cached: the next publish tries again.
  const connectProducer = (): Promise<void> =>
    (producerUp ??= (async () => {
      await faults?.connect?.();
      await withTimeout(producer.connect(), sendTimeoutMs, "kafka producer connect");
    })().catch((err: unknown) => {
      producerUp = undefined;
      throw err;
    }));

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
    const runConfig: KafkaJS.ConsumerRunConfig = {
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
        await faults?.afterHandle?.(event, c.name);
      },
    };
    running.push(consumer);
    try {
      await consumer.connect();
      await consumer.subscribe({ topics: [...opts.topics] });
      await consumer.run(runConfig);
    } catch (err) {
      running.splice(running.indexOf(consumer), 1);
      await consumer.disconnect().catch(() => undefined);
      throw err;
    }
  }

  async function run(batch: readonly EventMessage[]): Promise<PublishResult> {
    try {
      await connectProducer();
    } catch (err) {
      safe(() => {
        logger.error({ count: batch.length, ...describeError(err) }, "kafka connect failed");
      });
      return {
        delivered: [],
        failed: batch.map((e): EventRef => ({ tenantId: e.tenantId, id: e.id })),
        transient: true,
      };
    }
    const byTopic = new Map<string, EventMessage[]>();
    for (const e of batch) {
      const list = byTopic.get(e.topic);
      if (list) list.push(e);
      else byTopic.set(e.topic, [e]);
    }
    const delivered: EventRef[] = [];
    const failed: EventRef[] = [];
    const state = { permanent: false };
    await Promise.all(
      [...byTopic].map(async ([topic, events]) => {
        const refs = events.map((e): EventRef => ({ tenantId: e.tenantId, id: e.id }));
        try {
          await faults?.send?.(topic);
          const t0 = Date.now();
          await producer.send({
            topic,
            messages: events.map((e) => ({
              key: e.key,
              value: encode(e),
              headers: recordHeaders(e.headers),
            })),
          });
          safe(() => opts.onMetric?.("produce_ms", Date.now() - t0, {}));
          delivered.push(...refs);
        } catch (err) {
          safe(() => {
            logger.error(
              { topic, count: events.length, ...describeError(err) },
              "kafka publish failed",
            );
          });
          failed.push(...refs);
          if (!isTransient(err)) state.permanent = true;
        }
      }),
    );
    return failed.length > 0 && !state.permanent
      ? { delivered, failed, transient: true }
      : { delivered, failed };
  }

  async function start(): Promise<void> {
    if (stopped) throw new Error("event bus stopped");
    await connectProducer();
    const batch = pending.splice(0);
    const results = await Promise.allSettled(batch.map(startConsumer));
    const errors: unknown[] = [];
    results.forEach((r, i) => {
      const c = batch[i];
      if (r.status === "rejected" && c !== undefined) {
        errors.push(r.reason);
        pending.push(c); // retried by the next start()
      }
    });
    if (errors.length > 0) throw new AggregateError(errors, "kafka consumers failed to start");
  }

  return {
    subscribe: (c) => {
      router.add(c);
      pending.push(c);
    },
    publish: async (batch) => {
      if (stopped) throw new Error("event bus stopped");
      try {
        await start(); // consumers registered since the last start begin reading before the first send
      } catch (err) {
        // A consumer that cannot start must not block publishing; the worker retries start().
        // A connect failure is reported per event by run() (transient), not thrown.
        safe(() => {
          logger.error(describeError(err), "kafka consumer start failed; will retry");
        });
      }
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
