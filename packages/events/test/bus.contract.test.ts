import { KafkaJS } from "@confluentinc/kafka-javascript";
import { uuidv7 } from "@wise-biz/ids";
import { startRedpanda } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createKafkaBus,
  createMemoryBus,
  createPgBus,
  defineConsumer,
  dlqTopic,
  ProvisionRefusedError,
  provisionTopics,
  TOPOLOGY,
} from "../src/index.ts";

import { eventually, message, setEventuallyTimeout, setupDb, silentLogger } from "./helpers.ts";

import type { EventBus, MetricName } from "../src/index.ts";

interface Harness {
  bus: EventBus;
  sleeps: number[];
  metrics: MetricName[];
  deadLetters: () => Promise<{ consumer: string; attempts: number; error: string }[]>;
  processedCount: () => Promise<number | undefined>;
}

let db: Awaited<ReturnType<typeof setupDb>>;
const kafkaBuses: EventBus[] = [];
let redpanda: Awaited<ReturnType<typeof startRedpanda>>;
beforeAll(async () => {
  [db, redpanda] = await Promise.all([setupDb(), startRedpanda()]);
}, 300_000);
afterAll(async () => {
  await Promise.allSettled(kafkaBuses.map((b) => b.stop())); // consumers off before the broker goes
  await Promise.allSettled([db.drop(), redpanda.stop()]);
});

let tenant = uuidv7(); // fresh per test: dead-letter and processed rows from other tests/adapters must not leak in

function common() {
  const sleeps: number[] = [];
  const metrics: MetricName[] = [];
  return {
    sleeps,
    metrics,
    backoff: {
      sleep: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 1,
    },
    onMetric: (n: MetricName) => metrics.push(n),
  };
}

const adapters: [string, () => Harness][] = [
  [
    "memory",
    () => {
      const c = common();
      const bus = createMemoryBus({ backoff: c.backoff, onMetric: c.onMetric });
      return {
        bus,
        sleeps: c.sleeps,
        metrics: c.metrics,
        deadLetters: () => Promise.resolve(bus.deadLetters.map((d) => ({ ...d }))),
        processedCount: () => Promise.resolve(undefined),
      };
    },
  ],
  [
    "pg",
    () => {
      const c = common();
      const bus = createPgBus({
        pool: db.worker,
        logger: silentLogger,
        backoff: c.backoff,
        onMetric: c.onMetric,
      });
      return {
        bus,
        sleeps: c.sleeps,
        metrics: c.metrics,
        deadLetters: async () =>
          (
            await db.admin.query<{ consumer: string; attempts: number; error: string }>(
              "select consumer, attempts, error from infra.dead_letters where tenant_id = $1",
              [tenant],
            )
          ).rows,
        processedCount: async () =>
          Number(
            (
              await db.admin.query<{ n: string }>(
                "select count(*) n from infra.processed_events where tenant_id = $1 and consumer like 'fail.%'",
                [tenant],
              )
            ).rows[0]?.n,
          ),
      };
    },
  ],
  [
    "kafka",
    () => {
      const c = common();
      const topic = `contract-${uuidv7()}`; // fresh topic per bus: no replay of other tests' records
      const inner = createKafkaBus({
        brokers: [redpanda.brokers],
        topics: [topic],
        pool: db.worker,
        logger: silentLogger,
        groupPrefix: `${topic}.`,
        backoff: c.backoff,
        onMetric: c.onMetric,
        redeliverDelayMs: 50,
      });
      let topicReady: Promise<void> | undefined;
      const ensureTopic = (): Promise<void> =>
        (topicReady ??= (async () => {
          const admin = new KafkaJS.Kafka({
            kafkaJS: { brokers: [redpanda.brokers] },
          }).admin();
          await admin.connect();
          await admin.createTopics({
            topics: [
              { topic, numPartitions: 3 },
              { topic: dlqTopic(topic), numPartitions: 1 },
            ],
          });
          await admin.disconnect();
        })());
      const bus: EventBus = {
        subscribe: (consumer) => {
          inner.subscribe(consumer);
        },
        publish: async (batch) => {
          await ensureTopic();
          return inner.publish(batch.map((m) => ({ ...m, topic })));
        },
        stop: () => inner.stop(),
      };
      kafkaBuses.push(bus);
      return {
        bus,
        sleeps: c.sleeps,
        metrics: c.metrics,
        deadLetters: async () =>
          (
            await db.admin.query<{ consumer: string; attempts: number; error: string }>(
              "select consumer, attempts, error from infra.dead_letters where tenant_id = $1",
              [tenant],
            )
          ).rows,
        processedCount: async () =>
          Number(
            (
              await db.admin.query<{ n: string }>(
                "select count(*) n from infra.processed_events where tenant_id = $1 and consumer like 'fail.%'",
                [tenant],
              )
            ).rows[0]?.n,
          ),
      };
    },
  ],
];

describe.each(adapters)("EventBus contract: %s", (name, make) => {
  // A Kafka adapter delivers after publish returns (group join, fetch, commit): allow for it; assertions are unchanged.
  beforeEach(() => {
    tenant = uuidv7();
    setEventuallyTimeout(name === "kafka" ? 20_000 : 2000);
  });

  it("routes by exact and wildcard patterns only", async () => {
    const { bus } = make();
    const seen: string[] = [];
    const rec = (n: string) => (e: { type: string; version: number }) => {
      seen.push(`${n}:${e.type}@${String(e.version)}`);
      return Promise.resolve();
    };
    bus.subscribe(
      defineConsumer({
        name: `route.exact-${uuidv7()}`,
        events: ["test.thing.happened@v1"],
        handle: rec("exact"),
      }),
    );
    bus.subscribe(
      defineConsumer({
        name: `route.wild-${uuidv7()}`,
        events: ["test.thing.happened@*"],
        handle: rec("wild"),
      }),
    );
    await bus.publish([
      message(tenant),
      message(tenant, { version: 2 }),
      message(tenant, { type: "test.other.happened" }),
    ]);
    await eventually(() => {
      expect([...seen].sort()).toEqual([
        "exact:test.thing.happened@1",
        "wild:test.thing.happened@1",
        "wild:test.thing.happened@2",
      ]);
    });
  });

  it("handles a redelivered batch once per consumer", async () => {
    const { bus, metrics } = make();
    const counts = new Map<string, number>();
    for (const n of ["dup.a", "dup.b"]) {
      const name = `${n}-${uuidv7()}`;
      bus.subscribe(
        defineConsumer({
          name,
          events: ["test.thing.happened@v1"],
          handle: (e) => {
            counts.set(`${name}${e.id}`, (counts.get(`${name}${e.id}`) ?? 0) + 1);
            return Promise.resolve();
          },
        }),
      );
    }
    const batch = [message(tenant), message(tenant)];
    await bus.publish(batch);
    await bus.publish(batch);
    await eventually(() => {
      expect(counts.size).toBe(4);
      expect([...counts.values()].every((v) => v === 1)).toBe(true);
      expect(metrics.filter((m) => m === "duplicate")).toHaveLength(4);
    });
  });

  it("retries a flaky handler with exponential backoff", async () => {
    const { bus, sleeps, metrics, deadLetters } = make();
    const attempts: number[] = [];
    let done = 0;
    bus.subscribe(
      defineConsumer({
        name: `flaky-${uuidv7()}`,
        events: ["test.thing.happened@v1"],
        handle: (_e, ctx) => {
          attempts.push(ctx.attempt);
          if (ctx.attempt < 3) return Promise.reject(new Error("boom"));
          done++;
          return Promise.resolve();
        },
      }),
    );
    await bus.publish([message(tenant)]);
    await eventually(async () => {
      expect(attempts).toEqual([1, 2, 3]);
      expect(done).toBe(1);
      expect(sleeps).toEqual([100, 200]); // random()=1 -> full delay
      expect(metrics.filter((m) => m === "retry")).toHaveLength(2);
      expect(await deadLetters()).toEqual([]);
    });
  });

  it("dead-letters after maxAttempts and keeps processing the batch and other consumers", async () => {
    const { bus, deadLetters, processedCount, metrics } = make();
    const name = `fail.${uuidv7()}`;
    const good: string[] = [];
    const bad = message(tenant, { payload: { poison: true } });
    const ok = message(tenant);
    bus.subscribe(
      defineConsumer({
        name,
        events: ["test.thing.happened@v1"],
        handle: (e) =>
          (e.payload as { poison?: boolean }).poison
            ? Promise.reject(new Error("x".repeat(2000)))
            : Promise.resolve(),
      }),
    );
    bus.subscribe(
      defineConsumer({
        name: `good-${uuidv7()}`,
        events: ["test.thing.happened@v1"],
        handle: (e) => {
          good.push(e.id);
          return Promise.resolve();
        },
      }),
    );
    const res = await bus.publish([bad, ok]);
    expect(res.failed).toEqual([]);
    expect(res.delivered.map((d) => d.id)).toEqual([bad.id, ok.id]); // parked = delivered
    await eventually(async () => {
      expect(good).toEqual([bad.id, ok.id]);
      const dl = (await deadLetters()).filter((d) => d.consumer === name);
      expect(dl).toHaveLength(1);
      expect(dl[0]?.attempts).toBe(3);
      expect(dl[0]?.error.length).toBeLessThanOrEqual(1000);
      expect(metrics).toContain("dead_letter");
      const processed = await processedCount();
      if (processed !== undefined) expect(processed).toBe(1); // only `ok`: failed attempts rolled back
    });
  });

  it("handles events with the same key in order for one consumer", async () => {
    const { bus } = make();
    const key = uuidv7();
    const seen: string[] = [];
    bus.subscribe(
      defineConsumer({
        name: `order-${uuidv7()}`,
        events: ["test.thing.happened@v1"],
        handle: async (e) => {
          // earlier events are slower: a concurrent handler would reorder
          await new Promise((r) => setTimeout(r, 5 - (e.payload as { n: number }).n));
          seen.push(e.id);
        },
      }),
    );
    const batch = [1, 2, 3, 4].map((n) => message(tenant, { key, payload: { n } }));
    await bus.publish(batch);
    await eventually(() => {
      expect(seen).toEqual(batch.map((m) => m.id));
    });
  });

  it("carries trace headers through to the consumer unchanged", async () => {
    const { bus } = make();
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const got: Record<string, unknown>[] = [];
    bus.subscribe(
      defineConsumer({
        name: `trace-${uuidv7()}`,
        events: ["test.thing.happened@v1"],
        handle: (e) => {
          got.push(e.headers);
          return Promise.resolve();
        },
      }),
    );
    await bus.publish([message(tenant, { headers: { traceparent, tracestate: "wb=1" } })]);
    await eventually(() => {
      expect(got[0]).toMatchObject({ traceparent, tracestate: "wb=1" });
    });
  });

  it("does not record an event as processed when the handler tx fails, and redelivers it", async () => {
    const { bus, metrics } = make();
    const attempts: number[] = [];
    let handled = 0;
    bus.subscribe(
      defineConsumer({
        name: `rollback-${uuidv7()}`,
        events: ["test.thing.happened@v1"],
        handle: (_e, ctx) => {
          attempts.push(ctx.attempt);
          if (ctx.attempt === 1) return Promise.reject(new Error("tx failed"));
          handled++;
          return Promise.resolve();
        },
      }),
    );
    const m = message(tenant);
    await bus.publish([m]);
    // a recorded first attempt would make the redelivery a duplicate and skip the handler
    await eventually(() => {
      expect(attempts).toEqual([1, 2]);
      expect(handled).toBe(1);
    });
    expect(metrics).not.toContain("duplicate");
    await bus.publish([m]); // now it is recorded: a second delivery is a duplicate
    await eventually(() => {
      expect(handled).toBe(1);
      expect(metrics.filter((x) => x === "duplicate")).toHaveLength(1);
    });
  });

  it("rejects duplicate consumer names and publishes after stop", async () => {
    const { bus } = make();
    const c = defineConsumer({
      name: `once-${uuidv7()}`,
      events: ["test.thing.happened@*"],
      handle: () => Promise.resolve(),
    });
    bus.subscribe(c);
    expect(() => {
      bus.subscribe(c);
    }).toThrow(/duplicate/);
    await bus.stop();
    await expect(bus.publish([message(tenant)])).rejects.toThrow(/stopped/);
  });
});

describe("kafka bus specifics", () => {
  it("skips an undecodable record and keeps consuming", async () => {
    const topic = `garbage-${uuidv7()}`;
    const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: [redpanda.brokers] } });
    const admin = kafka.admin();
    await admin.connect();
    await admin.createTopics({ topics: [{ topic, numPartitions: 1 }] });
    await admin.disconnect();
    const raw = kafka.producer();
    await raw.connect();
    await raw.send({ topic, messages: [{ key: "k", value: "not json" }] });
    await raw.disconnect();
    const bus = createKafkaBus({
      brokers: [redpanda.brokers],
      topics: [topic],
      pool: db.worker,
      logger: silentLogger,
      groupPrefix: `${topic}.`,
    });
    kafkaBuses.push(bus);
    const seen: string[] = [];
    bus.subscribe(
      defineConsumer({
        name: `c-${uuidv7()}`,
        events: ["test.thing.happened@v1"],
        handle: (e) => {
          seen.push(e.id);
          return Promise.resolve();
        },
      }),
    );
    const ev = message(uuidv7(), { topic });
    const res = await bus.publish([ev]);
    expect(res.delivered).toEqual([{ tenantId: ev.tenantId, id: ev.id }]);
    setEventuallyTimeout(20_000);
    await eventually(() => {
      expect(seen).toEqual([ev.id]);
    });
  });

  it("rejects publish after stop", async () => {
    const bus = createKafkaBus({
      brokers: [redpanda.brokers],
      topics: ["t"],
      pool: db.worker,
      logger: silentLogger,
    });
    await bus.stop();
    await expect(bus.publish([message(uuidv7())])).rejects.toThrow(/stopped/);
  });
});

describe("topic provisioning", () => {
  const kafkaAdmin = async <T>(fn: (a: KafkaJS.Admin) => Promise<T>): Promise<T> => {
    const a = new KafkaJS.Kafka({ kafkaJS: { brokers: [redpanda.brokers] } }).admin();
    await a.connect();
    try {
      return await fn(a);
    } finally {
      await a.disconnect();
    }
  };
  const partitionCount = (name: string): Promise<number> =>
    kafkaAdmin(
      async (a) => (await a.fetchTopicMetadata({ topics: [name] })).at(0)?.partitions.length ?? 0,
    );

  it("creates the full topology; a second run is a no-op", async () => {
    const brokers = [redpanda.brokers];
    const first = await provisionTopics({ brokers });
    expect(first.created).toHaveLength(TOPOLOGY.length);
    expect(TOPOLOGY.reduce((n, t) => n + t.partitions, 0)).toBe(438);
    expect(await partitionCount("sales")).toBe(48);
    expect(await partitionCount("sales.dlq")).toBe(6);
    const second = await provisionTopics({ brokers });
    expect(second).toEqual({
      created: [],
      partitionsRaised: [],
      configAltered: [],
      unchanged: TOPOLOGY.map((t) => t.name),
    });
  }, 120_000);

  it("raises partitions, refuses to lower them, refuses a cleanup change without force", async () => {
    const brokers = [redpanda.brokers];
    const name = `prov-${uuidv7()}`;
    const spec = { name, partitions: 3, cleanupPolicy: "delete" } as const;
    expect((await provisionTopics({ brokers, topology: [spec] })).created).toEqual([name]);

    const raised = await provisionTopics({ brokers, topology: [{ ...spec, partitions: 5 }] });
    expect(raised.partitionsRaised).toEqual([name]);
    expect(await partitionCount(name)).toBe(5);

    const lower = provisionTopics({ brokers, topology: [{ ...spec, partitions: 2 }], force: true });
    await expect(lower).rejects.toBeInstanceOf(ProvisionRefusedError);
    expect(await partitionCount(name)).toBe(5);

    const compact = { ...spec, partitions: 5, cleanupPolicy: "compact" } as const;
    await expect(provisionTopics({ brokers, topology: [compact] })).rejects.toThrow(
      /cleanup.policy/,
    );
    expect(
      (await provisionTopics({ brokers, topology: [compact], force: true })).configAltered,
    ).toEqual([name]);
    expect((await provisionTopics({ brokers, topology: [compact] })).unchanged).toEqual([name]);
  }, 60_000);

  it("a dead letter lands in the table and on the topic's .dlq", async () => {
    const topic = `dlq-${uuidv7()}`;
    await provisionTopics({
      brokers: [redpanda.brokers],
      topology: [
        { name: topic, partitions: 1, cleanupPolicy: "delete" },
        { name: dlqTopic(topic), partitions: 1, cleanupPolicy: "delete" },
      ],
    });
    const name = `bad-${uuidv7()}`;
    const bus = createKafkaBus({
      brokers: [redpanda.brokers],
      topics: [topic],
      pool: db.worker,
      logger: silentLogger,
      groupPrefix: `${topic}.`,
      backoff: { baseMs: 1, sleep: () => Promise.resolve() },
    });
    kafkaBuses.push(bus);
    bus.subscribe(
      defineConsumer({
        name,
        events: ["test.thing.happened@v1"],
        maxAttempts: 2,
        handle: () => Promise.reject(new Error("boom")),
      }),
    );
    const ev = message(uuidv7(), { topic });
    await bus.publish([ev]);

    const raw = new KafkaJS.Kafka({ kafkaJS: { brokers: [redpanda.brokers] } }).consumer({
      kafkaJS: { groupId: `dlq-${uuidv7()}`, fromBeginning: true },
    });
    await raw.connect();
    await raw.subscribe({ topics: [dlqTopic(topic)] });
    const got: { key: string; value: string; headers: Record<string, string> }[] = [];
    await raw.run({
      eachMessage: ({ message: m }) => {
        got.push({
          key: m.key?.toString() ?? "",
          value: m.value?.toString() ?? "",
          headers: Object.fromEntries(
            Object.entries(m.headers ?? {}).map(([k, v]) => [k, String(v)]),
          ),
        });
        return Promise.resolve();
      },
    });
    setEventuallyTimeout(30_000);
    try {
      await eventually(async () => {
        expect(got).toHaveLength(1);
        const { rows } = await db.admin.query<{ consumer: string }>(
          "select consumer from infra.dead_letters where tenant_id = $1 and event_id = $2",
          [ev.tenantId, ev.id],
        );
        expect(rows.map((r) => r.consumer)).toEqual([name]);
      });
    } finally {
      await raw.disconnect();
    }
    expect(got[0]?.key).toBe(ev.key);
    expect(JSON.parse(got[0]?.value ?? "{}")).toMatchObject({ id: ev.id, tenantId: ev.tenantId });
    expect(got[0]?.headers).toMatchObject({ "wb-consumer": name, "wb-attempts": "2" });
  }, 60_000);
});

describe("kafka bus lifecycle and poison records", () => {
  const readTopic = async (
    topic: string,
  ): Promise<{ key: string; value: string; headers: Record<string, string> }[]> => {
    const raw = new KafkaJS.Kafka({ kafkaJS: { brokers: [redpanda.brokers] } }).consumer({
      kafkaJS: { groupId: `read-${uuidv7()}`, fromBeginning: true },
    });
    await raw.connect();
    await raw.subscribe({ topics: [topic] });
    const got: { key: string; value: string; headers: Record<string, string> }[] = [];
    await raw.run({
      eachMessage: ({ message: m }) => {
        got.push({
          key: m.key?.toString() ?? "",
          value: m.value?.toString() ?? "",
          headers: Object.fromEntries(
            Object.entries(m.headers ?? {}).map(([k, v]) => [k, String(v)]),
          ),
        });
        return Promise.resolve();
      },
    });
    // Closure over `got`: caller polls it, then disconnects through the returned array's owner.
    (got as unknown as { stop: () => Promise<void> }).stop = () => raw.disconnect();
    return got;
  };
  const stopReader = (got: unknown): Promise<void> => (got as { stop: () => Promise<void> }).stop();

  it("stop lets an in-flight handler commit its offset (no redelivery to a fresh consumer)", async () => {
    const topic = `stop-${uuidv7()}`;
    await provisionTopics({
      brokers: [redpanda.brokers],
      topology: [{ name: topic, partitions: 1, cleanupPolicy: "delete" }],
    });
    const name = `slow-${uuidv7()}`;
    const mk = (): EventBus =>
      createKafkaBus({
        brokers: [redpanda.brokers],
        topics: [topic],
        pool: db.worker,
        logger: silentLogger,
        groupPrefix: `${topic}.`,
        handlerTimeoutMs: 20_000,
      });
    const bus = mk();
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls: string[] = [];
    let finished = false;
    bus.subscribe(
      defineConsumer({
        name,
        events: ["test.thing.happened@v1"],
        handle: async (e) => {
          calls.push(e.id);
          started();
          await gate;
          finished = true;
        },
      }),
    );
    const ev = message(uuidv7(), { topic });
    await bus.publish([ev]);
    await startedP;
    const stopping = bus.stop();
    setTimeout(release, 500);
    await stopping;
    expect(finished).toBe(true); // stop waited for the handler
    expect(calls).toEqual([ev.id]);

    const admin = new KafkaJS.Kafka({ kafkaJS: { brokers: [redpanda.brokers] } }).admin();
    await admin.connect();
    try {
      const offs = await admin.fetchOffsets({ groupId: `${topic}.${name}`, topics: [topic] });
      expect(offs[0]?.partitions[0]?.offset).toBe("1"); // committed past the in-flight record
    } finally {
      await admin.disconnect();
    }
  }, 60_000);

  it("parks an undecodable record on .dlq with its raw bytes, then moves on", async () => {
    const topic = `poison-${uuidv7()}`;
    await provisionTopics({
      brokers: [redpanda.brokers],
      topology: [
        { name: topic, partitions: 1, cleanupPolicy: "delete" },
        { name: dlqTopic(topic), partitions: 1, cleanupPolicy: "delete" },
      ],
    });
    const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: [redpanda.brokers] } });
    const raw = kafka.producer();
    await raw.connect();
    await raw.send({
      topic,
      messages: [{ key: "k", value: "not json", headers: { traceparent: "00-abc" } }],
    });
    await raw.disconnect();
    const name = `c-${uuidv7()}`;
    const failFirst = { n: 2 };
    const bus = createKafkaBus({
      brokers: [redpanda.brokers],
      topics: [topic],
      pool: db.worker,
      logger: silentLogger,
      groupPrefix: `${topic}.`,
      redeliverDelayMs: 50,
      faults: {
        send: (t) => {
          if (t === dlqTopic(topic) && failFirst.n-- > 0) throw new Error("dlq produce down");
        },
      },
    });
    kafkaBuses.push(bus);
    bus.subscribe(
      defineConsumer({
        name,
        events: ["test.thing.happened@v1"],
        handle: () => Promise.resolve(),
      }),
    );
    await bus.start?.();
    const got = await readTopic(dlqTopic(topic));
    setEventuallyTimeout(30_000);
    try {
      await eventually(() => {
        expect(got).toHaveLength(1);
      });
      await new Promise((r) => setTimeout(r, 1500)); // a failed produce redelivers; success must not duplicate
    } finally {
      await stopReader(got);
    }
    expect(failFirst.n).toBeLessThan(0); // the produce was retried after failing: offset was not stored
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      key: "k",
      value: "not json",
      headers: {
        traceparent: "00-abc",
        "wb-consumer": name,
        "wb-error": "undecodable",
        "wb-attempts": "0",
      },
    });
  }, 60_000);
});
