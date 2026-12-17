import { ROOT_CONTEXT, TraceFlags, context, createTraceState, trace } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { appendOutbox } from "../src/index.ts";

import { uuid7 } from "./helpers.ts";

import type { TxHandle } from "../src/tx.ts";
import type { Context, ContextManager } from "@opentelemetry/api";

// Synchronous stand-in for the SDK context manager (no dependency): active context is a stack.
const stack: Context[] = [];
const sync: ContextManager = {
  active: () => stack.at(-1) ?? ROOT_CONTEXT,
  with: (c, fn, thisArg, ...args) => {
    stack.push(c);
    try {
      return fn.call(thisArg, ...args);
    } finally {
      stack.pop();
    }
  },
  bind: (_c, target) => target,
  enable: () => sync,
  disable: () => sync,
};
context.setGlobalContextManager(sync);

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const SPAN_ID = "b7ad6b7169203331";

/** Captures the header JSON (param index 6) of each outbox row. No DB: appendOutbox reads the context synchronously. */
function capture(): { tx: TxHandle; headers: () => Record<string, string>[] } {
  const params: unknown[][] = [];
  const tx = {
    query: (_text: string, values: unknown[]) => {
      params.push(values);
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  } as unknown as TxHandle;
  return {
    tx,
    // One appendOutbox call per test: the first query's values hold 7 columns per row; headers are column 6.
    headers: () =>
      (params[0] ?? [])
        .filter((_, i) => i % 7 === 6)
        .map((h) => JSON.parse(String(h)) as Record<string, string>),
  };
}

const event = (headers?: Record<string, string>) => ({
  id: uuid7(),
  topic: "wb.test",
  key: "k",
  type: "test.thing.happened@v1",
  version: 1,
  payload: { n: 1 },
  ...(headers ? { headers } : {}),
});

const inSpan = (flags: number, state?: string) =>
  trace.setSpan(
    ROOT_CONTEXT,
    trace.wrapSpanContext({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      traceFlags: flags,
      ...(state ? { traceState: createTraceState(state) } : {}),
    }),
  );

describe("appendOutbox trace headers", () => {
  it("copies W3C traceparent from the active span into the row headers", async () => {
    const c = capture();
    await context.with(inSpan(TraceFlags.SAMPLED), () => appendOutbox(c.tx, [event()]));
    expect(c.headers()).toEqual([{ traceparent: `00-${TRACE_ID}-${SPAN_ID}-01` }]);
  });

  it("copies tracestate and drops baggage-like keys", async () => {
    const c = capture();
    await context.with(inSpan(TraceFlags.SAMPLED, "vendor=abc"), () =>
      appendOutbox(c.tx, [event()]),
    );
    expect(c.headers()).toEqual([
      { traceparent: `00-${TRACE_ID}-${SPAN_ID}-01`, tracestate: "vendor=abc" },
    ]);
  });

  it("keeps the caller's headers and does not add baggage", async () => {
    const c = capture();
    await context.with(inSpan(TraceFlags.NONE), () =>
      appendOutbox(c.tx, [event({ "x-kind": "a" })]),
    );
    expect(c.headers()).toEqual([{ traceparent: `00-${TRACE_ID}-${SPAN_ID}-00`, "x-kind": "a" }]);
  });

  it("adds nothing without an active span", async () => {
    const c = capture();
    await appendOutbox(c.tx, [event()]);
    expect(c.headers()).toEqual([{}]);
  });

  it("adds nothing for an invalid (all-zero) span context", async () => {
    const c = capture();
    await context.with(
      trace.setSpan(
        ROOT_CONTEXT,
        trace.wrapSpanContext({ traceId: "0".repeat(32), spanId: SPAN_ID, traceFlags: 1 }),
      ),
      () => appendOutbox(c.tx, [event()]),
    );
    expect(c.headers()).toEqual([{}]);
  });
});
