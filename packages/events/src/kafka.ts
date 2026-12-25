import { KafkaJS } from "@confluentinc/kafka-javascript";

import { describeError, safe } from "./deliver.ts";
import {
  decode,
  encode,
  isTransientProduceError,
  recordHeaders,
  sleep,
  withTimeout,
} from "./kafka-codec.ts";
import { DEFAULT_KAFKA_HANDLER_TIMEOUT_MS, DEFAULT_KAFKA_SEND_TIMEOUT_MS } from "./kafka-types.ts";
import { ConsumerRouter } from "./router.ts";
import { dlqTopic } from "./topology.ts";
import { createInTx, deliverInTx } from "./tx.ts";

import type { EventBus } from "./bus.ts";
import type { ConsumerDefinition } from "./consumer.ts";
import type { KafkaBusOptions } from "./kafka-types.ts";
import type { BusLogger, EventMessage, EventRef, PublishResult } from "./message.ts";

export { DEFAULT_KAFKA_HANDLER_TIMEOUT_MS, DEFAULT_KAFKA_SEND_TIMEOUT_MS } from "./kafka-types.ts";
export type { KafkaBusOptions, KafkaFaults, KafkaSasl } from "./kafka-types.ts";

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
      logger: clientLogger(logger),
    },
  });
  const producer = kafka.producer({
    kafkaJS: { idempotent: true, acks: -1 },
    "message.timeout.ms": sendTimeoutMs, // default 300 s would outlive the relay lease
  });
  let producerUp: Promise<void> | undefined;
  let stopped = false;
  const inFlight = new Set<Promise<void>>(); // eachMessage work that stop() waits for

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
    const handleRecord = async (
      topic: string,
      message: KafkaJS.EachMessagePayload["message"],
    ): Promise<void> => {
      let event: EventMessage;
      try {
        event = decode(topic, message.key, message.value);
      } catch (err) {
        // No tenant, so no dead-letter row: park the raw record on <topic>.dlq, then move on.
        // If that produce fails the throw keeps the offset unstored and the record is re-read.
        const dlq = dlqTopic(topic);
        try {
          await faults?.send?.(dlq);
          await connectProducer();
          await producer.send({
            topic: dlq,
            messages: [
              {
                key: message.key,
                value: message.value,
                headers: {
                  ...message.headers,
                  "wb-consumer": c.name,
                  "wb-error": "undecodable",
                  "wb-attempts": "0",
                },
              },
            ],
          });
        } catch (sendErr) {
          safe(() => {
            logger.error(
              { consumer: c.name, topic, offset: message.offset, ...describeError(sendErr) },
              "undecodable record: dead-letter produce failed; will be re-read",
            );
          });
          await sleep(redeliverDelayMs);
          throw sendErr;
        }
        safe(() => {
          logger.error(
            { consumer: c.name, topic, offset: message.offset, ...describeError(err) },
            "undecodable record parked on dlq",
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
    };
    const runConfig: KafkaJS.ConsumerRunConfig = {
      partitionsConsumedConcurrently: opts.partitionsConsumedConcurrently ?? 4,
      eachMessage: ({ topic, message }) => {
        // A handler never starts after stop(); throwing leaves the offset unstored, so the record is re-read.
        if (stopped) return Promise.reject(new Error("event bus stopped"));
        const work = handleRecord(topic, message);
        inFlight.add(work);
        const done = (): void => {
          inFlight.delete(work);
        };
        work.then(done, done);
        return work;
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
          if (!isTransientProduceError(err)) state.permanent = true;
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
      // Let in-flight records finish and store their offsets; bounded by the handler timeout.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise<void>((r) => {
          timer = setTimeout(r, timeoutMs + 1000);
        }),
      ]);
      clearTimeout(timer);
      await Promise.allSettled([
        ...running.splice(0).map((c) => c.disconnect()),
        producerUp ? producer.disconnect() : undefined,
      ]);
    },
  };
}

/**
 * Routes the client's own logs (librdkafka connect errors and the like) through the bus logger, so they
 * get the same redaction as ours. The client's default logger writes to the console. Debug is dropped.
 */
function clientLogger(logger: BusLogger): KafkaJS.Logger {
  const ignore = (): void => undefined;
  const self: KafkaJS.Logger = {
    info: (message, extra) => {
      logger.info({ ...extra }, message);
    },
    warn: (message, extra) => {
      logger.warn({ ...extra }, message);
    },
    error: (message, extra) => {
      logger.error({ ...extra }, message);
    },
    debug: ignore,
    namespace: () => self,
    setLogLevel: ignore,
  };
  return self;
}
