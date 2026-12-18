import { describe, expect, it } from "vitest";

import {
  decode,
  encode,
  isTransientProduceError,
  recordHeaders,
  withTimeout,
} from "../src/kafka-codec.ts";

import type { EventMessage } from "../src/message.ts";

const event: EventMessage = {
  id: "0193f0a0-0000-7000-8000-000000000001",
  tenantId: "0193f0a0-0000-7000-8000-000000000002",
  topic: "sales",
  key: "branch-1",
  type: "sales.sale.completed",
  version: 1,
  payload: { total: 1250 },
  headers: { traceparent: "00-abc-def-01", attempt: 2 },
  createdAt: new Date("2026-12-18T00:00:00.000Z"),
};

const buf = (o: unknown): Buffer => Buffer.from(JSON.stringify(o), "utf8");

describe("kafka codec", () => {
  it("round-trips an event, taking the key from the record", () => {
    const back = decode("sales", Buffer.from("branch-1"), Buffer.from(encode(event)));
    expect(back).toEqual(event);
  });

  it("falls back to the tenant id as key and to empty headers", () => {
    const wire = JSON.parse(encode(event)) as Record<string, unknown>;
    delete wire.headers;
    const back = decode("sales", null, buf(wire));
    expect(back.key).toBe(event.tenantId);
    expect(back.headers).toEqual({});
  });

  it("rejects an empty value and a malformed envelope", () => {
    expect(() => decode("sales", null, null)).toThrow("empty record value");
    expect(() => decode("sales", null, buf({ id: "x", tenantId: "t", type: "y" }))).toThrow(
      "malformed event envelope",
    );
    expect(() => decode("sales", null, Buffer.from("{not json"))).toThrow(SyntaxError);
  });

  it("writes record headers as strings and drops undefined values", () => {
    expect(recordHeaders({ a: "x", b: 2, c: { d: true }, e: undefined })).toEqual({
      a: "x",
      b: "2",
      c: '{"d":true}',
    });
  });

  it("treats only bad-record errors as permanent", () => {
    expect(isTransientProduceError(new Error("broker transport failure"))).toBe(true);
    expect(isTransientProduceError(null)).toBe(true);
    expect(isTransientProduceError({ code: 7 })).toBe(true);
    expect(isTransientProduceError({ code: "ERR_UNKNOWN_TOPIC_OR_PART" })).toBe(false);
    expect(isTransientProduceError({ code: {}, message: "Broker: Message size too large" })).toBe(
      false,
    );
    expect(isTransientProduceError({ message: 42 })).toBe(true);
  });

  it("times out a slow promise and passes a fast one through", async () => {
    await expect(withTimeout(new Promise(() => undefined), 5, "produce")).rejects.toThrow(
      "produce timed out after 5 ms",
    );
    await expect(withTimeout(Promise.resolve(3), 1000, "produce")).resolves.toBe(3);
    await expect(withTimeout(Promise.reject(new Error("boom")), 1000, "produce")).rejects.toThrow(
      "boom",
    );
  });
});
