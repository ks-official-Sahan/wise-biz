import { uuidv7 } from "@wise-biz/ids";
import { describe, expect, it, vi } from "vitest";

import { CONSUMED_TOPICS, createBus, startBusInBackground } from "../src/bus.ts";

import { until } from "./helpers.ts";

import type { EventBus } from "@wise-biz/events";
import type pg from "pg";

const pool = {} as unknown as pg.Pool;

describe("createBus", () => {
  it("consumes base topics only, never the dead-letter partners", () => {
    expect(CONSUMED_TOPICS).toContain("sales");
    expect(CONSUMED_TOPICS.some((t) => t.endsWith(".dlq"))).toBe(false);
  });

  it("memory and pg build without Kafka settings", () => {
    const deps = { pool, logger: console, onMetric: undefined, handlerTimeoutMs: 1000 };
    expect(typeof createBus({ EVENT_BUS: "memory" }, deps).publish).toBe("function");
    expect(typeof createBus({ EVENT_BUS: "pg" }, deps).publish).toBe("function");
  });

  it("kafka without brokers fails loudly", () => {
    const deps = { pool, logger: console, onMetric: undefined, handlerTimeoutMs: 1000 };
    expect(() => createBus({ EVENT_BUS: "kafka" }, deps)).toThrow(/KAFKA_BROKERS/);
  });

  it("an unreachable broker never leaks the SASL password into logs", async () => {
    const PASSWORD = `pw-${uuidv7()}`;
    const calls: unknown[] = [];
    const spy = (...a: unknown[]): void => {
      calls.push(a);
    };
    const bus = createBus(
      {
        EVENT_BUS: "kafka",
        KAFKA_BROKERS: ["127.0.0.1:1"],
        KAFKA_TLS: true,
        KAFKA_SASL_MECHANISM: "scram-sha-512",
        KAFKA_SASL_USERNAME: "wb",
        KAFKA_SASL_PASSWORD: PASSWORD,
      },
      {
        pool,
        logger: { info: spy, warn: spy, error: spy, debug: spy } as never,
        onMetric: undefined,
        handlerTimeoutMs: 1000,
      },
    );
    const t = uuidv7();
    const res = await bus.publish([
      {
        id: uuidv7(),
        tenantId: t,
        topic: "sales",
        key: t,
        type: "x.y.z",
        version: 1,
        payload: {},
      } as never,
    ]);
    await bus.stop();
    expect(res.failed).toHaveLength(1);
    expect(res.transient).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(calls)).not.toContain(PASSWORD);
  }, 60_000);
});

describe("startBusInBackground", () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  it("retries a failing start with backoff until it succeeds, then stops retrying", async () => {
    let calls = 0;
    const bus = {
      start: () => (++calls < 3 ? Promise.reject(new Error("down")) : Promise.resolve()),
    } as unknown as EventBus;
    const stop = startBusInBackground(bus, logger, { minMs: 1, maxMs: 5 });
    await until(() => Promise.resolve(calls === 3));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(3);
    stop();
  });

  it("stop cancels the retry loop", async () => {
    let calls = 0;
    const bus = {
      start: () => {
        calls++;
        return Promise.reject(new Error("down"));
      },
    } as unknown as EventBus;
    const stop = startBusInBackground(bus, logger, { minMs: 5, maxMs: 5 });
    await until(() => Promise.resolve(calls >= 1));
    stop();
    const seen = calls;
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBeLessThanOrEqual(seen + 1);
  });
});
