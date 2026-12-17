import { describe, expect, it } from "vitest";

import { defineConsumer } from "../src/consumer.ts";
import { deliver } from "../src/deliver.ts";

import type { DeliverDeps } from "../src/deliver.ts";
import type { EventMessage, MetricName } from "../src/message.ts";

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const consumer = defineConsumer({
  name: "trace.unit",
  events: ["a.b.c@v1"],
  maxAttempts: 2,
  handle: () => Promise.resolve(),
});
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";

function ev(
  headers: Record<string, unknown>,
  createdAt = new Date(Date.now() - 5_000),
): EventMessage {
  return {
    id: "01890000-0000-7000-8000-000000000001",
    tenantId: "01890000-0000-7000-8000-0000000000aa",
    topic: "t",
    key: "k",
    type: "a.b.c",
    version: 1,
    payload: { secret: "do-not-log" },
    headers,
    createdAt,
  };
}

function run(headers: Record<string, unknown>, opts: { fail?: boolean; deadFail?: boolean } = {}) {
  const metrics: { name: MetricName; value: number; labels: Record<string, string> }[] = [];
  const deps: DeliverDeps = {
    logger: silent,
    onMetric: (name, value, labels) => metrics.push({ name, value, labels }),
    backoff: { sleep: () => Promise.resolve() },
  };
  const attempt = (): Promise<"done"> =>
    opts.fail ? Promise.reject(new Error("boom")) : Promise.resolve("done");
  const dead = (): Promise<void> =>
    opts.deadFail ? Promise.reject(new Error("pg down")) : Promise.resolve();
  return deliver(deps, consumer, ev(headers), attempt, dead).then((r) => ({ r, metrics }));
}

describe("deliver: consumer span context and lag metrics", () => {
  it("records consumer lag and handle time labelled by consumer only", async () => {
    const { r, metrics } = await run({ traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: "v=1" });
    expect(r).toBe("ok");
    const lag = metrics.find((m) => m.name === "consumer_lag_ms");
    expect(lag?.value).toBeGreaterThanOrEqual(5_000);
    expect(lag?.labels).toEqual({ consumer: "trace.unit" });
    expect(metrics.some((m) => m.name === "handle_ms")).toBe(true);
  });

  it.each([
    ["no headers", {}],
    ["malformed traceparent", { traceparent: "not-a-trace" }],
    ["non-string traceparent", { traceparent: 7 }],
    ["all-zero trace id", { traceparent: `00-${"0".repeat(32)}-${SPAN}-01` }],
    ["empty tracestate", { traceparent: `00-${TRACE}-${SPAN}-00`, tracestate: "" }],
  ])("delivers with %s", async (_name, headers) => {
    expect(await run(headers)).toMatchObject({ r: "ok" });
  });

  it("retries a transient failure, then reports a duplicate as duplicate", async () => {
    const metrics: MetricName[] = [];
    let n = 0;
    const deps: DeliverDeps = {
      logger: silent,
      onMetric: (name) => metrics.push(name),
      backoff: { sleep: () => Promise.resolve() },
    };
    const attempt = (): Promise<"done" | "duplicate"> =>
      n++ === 0 ? Promise.reject(new Error("transient")) : Promise.resolve("duplicate");
    const r = await deliver(deps, consumer, ev({}), attempt, () => Promise.resolve());
    expect(r).toBe("ok");
    expect(n).toBe(2);
    expect(metrics).toContain("duplicate");
    expect(metrics).not.toContain("dead_letter");
  });

  it("dead-letter path reports ok when parked and failed when parking fails; payload never reaches metrics", async () => {
    const parked = await run({}, { fail: true });
    expect(parked.r).toBe("ok");
    expect(parked.metrics.some((m) => m.name === "dead_letter")).toBe(true);
    const failed = await run({}, { fail: true, deadFail: true });
    expect(failed.r).toBe("failed");
    expect(JSON.stringify(failed.metrics)).not.toContain("do-not-log");
  });
});
