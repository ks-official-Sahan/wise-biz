import type { BackoffOptions } from "./deliver.ts";
import type { EventMessage, OnMetric, BusLogger } from "./message.ts";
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
