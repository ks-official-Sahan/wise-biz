import { appendOutbox, claimOutboxBatch, withTenantTx } from "@wise-biz/db";
import { createKafkaBus, defineConsumer, provisionTopics } from "@wise-biz/events";
import { uuidv7 } from "@wise-biz/ids";
import { startRedpanda } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRelay, toMessage } from "../src/relay.ts";

import { setupDb, silentLogger, unpublished, until } from "./helpers.ts";

import type { Db } from "./helpers.ts";
import type { EventBus, KafkaFaults } from "@wise-biz/events";

const TOPIC = "test";
let db: Db;
let redpanda: Awaited<ReturnType<typeof startRedpanda>>;
const buses: EventBus[] = [];

beforeAll(async () => {
  [db, redpanda] = await Promise.all([setupDb(), startRedpanda()]);
  await provisionTopics({
    brokers: [redpanda.brokers],
    topology: [
      { name: TOPIC, partitions: 3, cleanupPolicy: "delete" },
      { name: `${TOPIC}.dlq`, partitions: 1, cleanupPolicy: "delete" },
    ],
  });
}, 300_000);
afterAll(async () => {
  await Promise.allSettled(buses.map((b) => b.stop())); // consumers off before the broker goes
  await Promise.allSettled([db.drop(), redpanda.stop()]);
});

async function seed(tenantId: string, n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => uuidv7());
  await withTenantTx(db.app, { tenantId, requestId: "test" }, (tx) =>
    appendOutbox(
      tx,
      ids.map((id, i) => ({
        id,
        topic: TOPIC,
        key: tenantId,
        type: "test.thing.happened",
        version: 1,
        payload: { i },
      })),
    ),
  );
  return ids;
}

/** A Kafka bus with one counting consumer (fresh group per call). */
function kafka(tenantId: string, faults?: KafkaFaults, sendTimeoutMs = 10_000) {
  const counts = new Map<string, number>();
  const bus = createKafkaBus({
    brokers: [redpanda.brokers],
    topics: [TOPIC],
    pool: db.worker,
    logger: silentLogger,
    groupPrefix: `${uuidv7()}.`,
    backoff: { sleep: () => Promise.resolve() },
    redeliverDelayMs: 50,
    sendTimeoutMs,
    ...(faults !== undefined && { faults }),
  });
  bus.subscribe(
    defineConsumer({
      name: `kill.${uuidv7()}`, // dedupe is per (consumer, event): a shared name would let other tests' buses win
      events: ["test.thing.happened@v1"],
      handle: (e) => {
        if (e.tenantId === tenantId) counts.set(e.id, (counts.get(e.id) ?? 0) + 1);
        return Promise.resolve();
      },
    }),
  );
  buses.push(bus);
  return { bus, counts };
}

const attemptsOf = async (tenantId: string): Promise<number[]> =>
  (
    await db.admin.query<{ attempts: number }>(
      "select attempts from infra.outbox where tenant_id = $1 order by attempts",
      [tenantId],
    )
  ).rows.map((r) => r.attempts);

const handledOnce = (counts: Map<string, number>, ids: string[]): boolean =>
  ids.every((id) => counts.get(id) === 1);

describe("relay on Kafka: crash recovery", () => {
  it("broker outage longer than maxAttempts: rows stay unpublished, none quarantined, all delivered after recovery", async () => {
    const tenant = uuidv7();
    let down = true;
    const { bus, counts } = kafka(tenant, {
      connect: () => {
        if (down) throw new Error("broker unreachable");
      },
    });
    const relay = createRelay({
      pool: db.worker,
      bus,
      logger: silentLogger,
      maxAttempts: 2,
      quarantineEveryTicks: 1,
    });
    const ids = await seed(tenant, 3);
    for (let i = 0; i < 5; i++) await expect(relay.tick()).rejects.toThrow(/failed to deliver/);
    expect(await unpublished(db.admin, tenant)).toBe(3);
    expect(await attemptsOf(tenant)).toEqual([0, 0, 0]);
    expect(await relay.quarantine()).toBe(0);
    down = false;
    await until(async () => {
      await relay.tick().catch(() => undefined);
      return (await unpublished(db.admin, tenant)) === 0;
    });
    await until(() => Promise.resolve(handledOnce(counts, ids)));
  });

  it("send fails a few times then recovers: no row lost", async () => {
    const tenant = uuidv7();
    let fails = 3;
    const { bus, counts } = kafka(tenant, {
      send: () => {
        if (fails-- > 0) throw new Error("send failed");
      },
    });
    const relay = createRelay({ pool: db.worker, bus, logger: silentLogger, maxAttempts: 2 });
    const ids = await seed(tenant, 4);
    await until(async () => {
      await relay.tick().catch(() => undefined);
      return (await unpublished(db.admin, tenant)) === 0;
    });
    await until(() => Promise.resolve(handledOnce(counts, ids)));
  });

  it("worker dies after claiming: a second relay delivers once the lease expires", async () => {
    const tenant = uuidv7();
    const { bus, counts } = kafka(tenant);
    const ids = await seed(tenant, 3);
    const claimed = await claimOutboxBatch(db.worker, {
      workerId: "dead-worker",
      leaseMs: 400,
      limit: 100,
    });
    expect(claimed.filter((r) => r.tenantId === tenant)).toHaveLength(3);
    const relay = createRelay({ pool: db.worker, bus, logger: silentLogger });
    expect(await relay.tick()).toBe(0); // lease still held
    await until(async () => {
      await relay.tick();
      return (await unpublished(db.admin, tenant)) === 0;
    });
    await until(() => Promise.resolve(handledOnce(counts, ids)));
  });

  it("broker acked but the relay died before marking: redelivery is deduped by the consumer", async () => {
    const tenant = uuidv7();
    const { bus, counts } = kafka(tenant);
    const ids = await seed(tenant, 3);
    const claimed = await claimOutboxBatch(db.worker, {
      workerId: "dead-worker",
      leaseMs: 400,
      limit: 100,
    });
    const mine = claimed.filter((r) => r.tenantId === tenant);
    const res = await bus.publish(mine.map(toMessage)); // acked; process "dies" before markPublished
    expect(res.failed).toHaveLength(0);
    expect(await unpublished(db.admin, tenant)).toBe(3);
    await until(() => Promise.resolve(handledOnce(counts, ids)));
    const relay = createRelay({ pool: db.worker, bus, logger: silentLogger });
    await until(async () => {
      await relay.tick(); // re-sends the same events after the lease
      return (await unpublished(db.admin, tenant)) === 0;
    });
    // the duplicate records are consumed and skipped by the (consumer, event id) dedupe
    await new Promise((r) => setTimeout(r, 1500));
    expect(handledOnce(counts, ids)).toBe(true);
  });

  it("handler committed but the offset was not stored: redelivery does not run the handler twice", async () => {
    const tenant = uuidv7();
    let crashed = 0;
    const { bus, counts } = kafka(tenant, {
      afterHandle: (e) => {
        if (e.tenantId === tenant && crashed++ === 0) throw new Error("crash before offset store");
      },
    });
    const relay = createRelay({ pool: db.worker, bus, logger: silentLogger });
    const ids = await seed(tenant, 3);
    await relay.tick();
    await until(() => Promise.resolve(crashed >= 4)); // 3 events + the redelivered first
    expect(handledOnce(counts, ids)).toBe(true);
  });

  it("two relays at once: every row published once and handled once", async () => {
    const tenant = uuidv7();
    const { bus, counts } = kafka(tenant);
    const a = createRelay({ pool: db.worker, bus, logger: silentLogger, batchSize: 7 });
    const b = createRelay({ pool: db.worker, bus, logger: silentLogger, batchSize: 7 });
    const ids = await seed(tenant, 30);
    await until(async () => {
      await Promise.all([a.tick(), b.tick()]);
      return (await unpublished(db.admin, tenant)) === 0;
    });
    await until(() => Promise.resolve(handledOnce(counts, ids)));
    expect(counts.size).toBe(30);
  });
});

describe("relay on Kafka: per-key order across replicas", () => {
  it("two relays with interleaved same-key rows: the consumer sees each key in outbox order", async () => {
    const tenant = uuidv7();
    const seen = new Map<string, number[]>();
    const bus = createKafkaBus({
      brokers: [redpanda.brokers],
      topics: [TOPIC],
      pool: db.worker,
      logger: silentLogger,
      groupPrefix: `${uuidv7()}.`,
      redeliverDelayMs: 50,
    });
    bus.subscribe(
      defineConsumer({
        name: `order.${uuidv7()}`,
        events: ["test.thing.happened@v1"],
        handle: (e) => {
          if (e.tenantId === tenant) {
            const p = e.payload as { k: string; i: number };
            seen.set(p.k, [...(seen.get(p.k) ?? []), p.i]);
          }
          return Promise.resolve();
        },
      }),
    );
    buses.push(bus);
    const a = createRelay({ pool: db.worker, bus, logger: silentLogger, batchSize: 5 });
    const b = createRelay({ pool: db.worker, bus, logger: silentLogger, batchSize: 5 });
    const KEYS = ["x", "y", "z"];
    const PER = 20;
    for (let i = 0; i < PER; i++) {
      await withTenantTx(db.app, { tenantId: tenant, requestId: "test" }, (tx) =>
        appendOutbox(
          tx,
          KEYS.map((k) => ({
            id: uuidv7(),
            topic: TOPIC,
            key: `${tenant}:${k}`,
            type: "test.thing.happened",
            version: 1,
            payload: { k, i },
          })),
        ),
      );
    }
    await until(async () => {
      await Promise.all([a.tick(), b.tick()]);
      return (await unpublished(db.admin, tenant)) === 0;
    });
    await until(() => Promise.resolve(KEYS.every((k) => seen.get(k)?.length === PER)));
    for (const k of KEYS) expect(seen.get(k)).toEqual(Array.from({ length: PER }, (_, i) => i));
  });
});
