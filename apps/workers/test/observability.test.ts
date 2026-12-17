import { context, trace } from "@opentelemetry/api";
import { node, tracing } from "@opentelemetry/sdk-node";
import { oldestUnpublishedAgeMs } from "@wise-biz/db";
import { createPgBus, defineConsumer } from "@wise-biz/events";
import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
    const handled: string[] = [];
    const consumer = defineConsumer({
      name: "trace.consumer",
      events: ["test.thing.happened@v1"],
      handle: () => {
        handled.push("x");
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
