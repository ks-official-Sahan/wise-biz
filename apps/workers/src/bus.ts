import { eventBusEnv, kafkaClientEnv, kafkaEnv } from "@wise-biz/env";
import { createKafkaBus, createMemoryBus, createPgBus, TOPOLOGY } from "@wise-biz/events";

import type { BusLogger, EventBus, KafkaFaults, OnMetric } from "@wise-biz/events";
import type pg from "pg";

export const BUS_ENV = {
  ...eventBusEnv,
  ...kafkaClientEnv,
  KAFKA_BROKERS: kafkaEnv.KAFKA_BROKERS.optional(), // not required for pg deployments
};

export type BusEnv = Readonly<{
  EVENT_BUS: "memory" | "pg" | "kafka";
  KAFKA_BROKERS?: readonly string[] | undefined;
  KAFKA_TLS?: boolean | undefined;
  KAFKA_SASL_MECHANISM?: "plain" | "scram-sha-256" | "scram-sha-512" | undefined;
  KAFKA_SASL_USERNAME?: string | undefined;
  KAFKA_SASL_PASSWORD?: string | undefined;
}>;

/** Consumers subscribe to the base topics; `*.dlq` partners are produced to, never consumed. */
export const CONSUMED_TOPICS: readonly string[] = TOPOLOGY.map((t) => t.name).filter(
  (n) => !n.endsWith(".dlq"),
);

export function createBus(
  env: BusEnv,
  deps: Readonly<{
    pool: pg.Pool;
    logger: BusLogger;
    onMetric: OnMetric | undefined;
    handlerTimeoutMs: number;
    faults?: KafkaFaults | undefined;
  }>,
): EventBus {
  const { pool, logger, onMetric, handlerTimeoutMs } = deps;
  if (env.EVENT_BUS === "memory") return createMemoryBus(onMetric ? { onMetric } : {});
  if (env.EVENT_BUS === "pg") return createPgBus({ pool, logger, onMetric, handlerTimeoutMs });
  if (env.KAFKA_BROKERS === undefined)
    throw new Error("KAFKA_BROKERS is required when EVENT_BUS=kafka");
  const sasl =
    env.KAFKA_SASL_MECHANISM !== undefined &&
    env.KAFKA_SASL_USERNAME !== undefined &&
    env.KAFKA_SASL_PASSWORD !== undefined
      ? {
          mechanism: env.KAFKA_SASL_MECHANISM,
          username: env.KAFKA_SASL_USERNAME,
          password: env.KAFKA_SASL_PASSWORD,
        }
      : undefined;
  return createKafkaBus({
    brokers: env.KAFKA_BROKERS,
    topics: CONSUMED_TOPICS,
    pool,
    logger,
    onMetric,
    handlerTimeoutMs,
    ...(env.KAFKA_TLS !== undefined && { ssl: env.KAFKA_TLS }),
    ...(sasl !== undefined && { sasl }),
    ...(deps.faults !== undefined && { faults: deps.faults }),
  });
}

/**
 * Start consumers in the background, retrying with capped backoff until up. Never blocks the relay and never
 * throws; an idle worker still drains its topics. Returns a stop function.
 */
export function startBusInBackground(
  bus: EventBus,
  logger: BusLogger,
  opts: Readonly<{ minMs?: number; maxMs?: number }> = {},
): () => void {
  if (bus.start === undefined) return () => undefined;
  const start = bus.start.bind(bus);
  const maxMs = opts.maxMs ?? 30_000;
  let delay = opts.minMs ?? 500;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const attempt = (): void => {
    start().then(
      () => undefined,
      (err: unknown) => {
        if (stopped) return;
        logger.warn(
          { errMessage: err instanceof Error ? err.message : "start failed" },
          "bus start failed; retrying",
        );
        timer = setTimeout(attempt, delay);
        delay = Math.min(delay * 2, maxMs);
      },
    );
  };
  attempt();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
