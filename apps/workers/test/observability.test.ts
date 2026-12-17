import { context, trace } from "@opentelemetry/api";
import { node, tracing } from "@opentelemetry/sdk-node";
import { oldestUnpublishedAgeMs } from "@wise-biz/db";
import { createPgBus, defineConsumer } from "@wise-biz/events";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEAD_LETTERS_OPEN_SQL } from "../src/metrics.ts";
import { createRelay } from "../src/relay.ts";

import { seedOutbox, setupDb, silentLogger, until } from "./helpers.ts";

import type { Db } from "./helpers.ts";
import type { EventBus } from "@wise-biz/events";

const exporter = new tracing.InMemorySpanExporter();
const provider = new node.NodeTracerProvider({
  spanProcessors: [new tracing.SimpleSpanProcessor(exporter)],
});
let db: Db;

beforeAll(async () => {
  provider.register();
  db = await setupDb();
});
afterAll(async () => {
  await db.drop();
  await provider.shutdown();
  trace.disable();
  context.disable();
});

describe("trace continuity", () => {
  it("one trace id from the API span through the outbox, the relay and the consumer span", async () => {
    const handled: (string | undefined)[] = [];
    const consumer = defineConsumer({
      name: "trace.consumer",
      events: ["test.thing.happened@v1"],
      handle: () => {
        // The handler runs inside the consumer span, so events it appends would carry its traceparent.
        handled.push(trace.getActiveSpan()?.spanContext().traceId);
        return Promise.resolve();
      },
    });
    const bus = createPgBus({
      pool: db.worker,
      logger: silentLogger,
      backoff: { sleep: () => Promise.resolve() },
    });
    bus.subscribe(consumer);
    const apiSpan = trace.getTracer("test").startSpan("POST /v1/test");
    const tenant = uuidv7();
    await context.with(trace.setSpan(context.active(), apiSpan), () =>
      seedOutbox(db.app, tenant, 1),
    );
    apiSpan.end();

    expect(await createRelay({ pool: db.worker, bus, logger: silentLogger }).tick()).toBe(1);
    await until(() => Promise.resolve(handled.length === 1));
    expect(handled[0]).toBe(apiSpan.spanContext().traceId);

    const consumerSpan = exporter
      .getFinishedSpans()
      .find((s) => s.name === "consume test.thing.happened");
    expect(consumerSpan?.spanContext().traceId).toBe(apiSpan.spanContext().traceId);
    expect(consumerSpan?.parentSpanContext?.spanId).toBe(apiSpan.spanContext().spanId);
    // Attributes carry ids and names only: no payload keys.
    expect(Object.keys(consumerSpan?.attributes ?? {}).sort()).toEqual([
      "wb.consumer",
      "wb.event.id",
      "wb.event.type",
      "wb.tenant_id",
    ]);
  });
});

describe("relay lag probe", () => {
  it("rises while publish fails (broker down) and clears after a successful publish", async () => {
    const tenant = uuidv7();
    await seedOutbox(db.app, tenant, 2);
    const down: EventBus = {
      publish: () => Promise.reject(new Error("broker down")),
      subscribe: () => undefined,
      stop: () => Promise.resolve(),
    };
    await expect(
      createRelay({ pool: db.worker, bus: down, logger: silentLogger }).tick(),
    ).rejects.toThrow("broker down");
    const first = await oldestUnpublishedAgeMs(db.worker);
    await new Promise((r) => setTimeout(r, 150));
    const later = await oldestUnpublishedAgeMs(db.worker);
    expect(first).not.toBeNull();
    expect(later ?? 0).toBeGreaterThan(first ?? 0);

    const up = createPgBus({
      pool: db.worker,
      logger: silentLogger,
      backoff: { sleep: () => Promise.resolve() },
    });
    expect(await createRelay({ pool: db.worker, bus: up, logger: silentLogger }).tick()).toBe(2);
    expect(await oldestUnpublishedAgeMs(db.worker)).toBeNull();
  });
});

describe("dead-letter probe", () => {
  it("counts open dead letters per consumer on the worker role and uses dead_letters_status_idx", async () => {
    const bad = defineConsumer({
      name: "trace.bad",
      events: ["test.thing.happened@v1"],
      maxAttempts: 1,
      handle: () => Promise.reject(new Error("nope")),
    });
    const bus = createPgBus({
      pool: db.worker,
      logger: silentLogger,
      backoff: { sleep: () => Promise.resolve() },
    });
    bus.subscribe(bad);
    await seedOutbox(db.app, uuidv7(), 1);
    expect(await createRelay({ pool: db.worker, bus, logger: silentLogger }).tick()).toBe(1);
    await until(async () => {
      const r = await db.worker.query<{ consumer: string; count: number }>(DEAD_LETTERS_OPEN_SQL);
      return r.rows.some((x) => x.consumer === "trace.bad" && x.count === 1);
    });
    const client = await db.worker.connect();
    try {
      await client.query("begin");
      await client.query("set local enable_seqscan = off");
      const plan = await client.query<{
        "QUERY PLAN": [{ Plan: { "Index Name"?: string; Plans?: unknown[] } }];
      }>(`explain (format json) ${DEAD_LETTERS_OPEN_SQL}`);
      await client.query("rollback");
      expect(JSON.stringify(plan.rows[0]?.["QUERY PLAN"])).toContain("dead_letters_status_idx");
    } finally {
      client.release();
    }
  });
});
