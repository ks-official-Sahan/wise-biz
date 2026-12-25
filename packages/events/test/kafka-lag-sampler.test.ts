import { describe, expect, it } from "vitest";

import {
  evaluate,
  groupLag,
  lagSeconds,
  p95,
  parseCsv,
  toCsvRow,
} from "../../../scripts/kafka-lag-sampler.mts";

import type { LagRow } from "../../../scripts/kafka-lag-sampler.mts";

const row = (group: string, ts: string, lagS: number, topic = "sales", partition = 0): LagRow => ({
  ts,
  group,
  topic,
  partition,
  lagS,
  lagMessages: lagS,
});

describe("p95 (nearest rank)", () => {
  it("is undefined for no samples and the value for one", () => {
    expect(p95([])).toBeUndefined();
    expect(p95([3])).toBe(3);
  });

  it("takes the ceil(0.95 n)-th smallest", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(p95(twenty)).toBe(19); // ceil(19) = 19th smallest
    expect(p95([5, 1, 4, 2, 3])).toBe(5); // ceil(4.75) = 5th
  });
});

describe("lagSeconds", () => {
  // offsetAt(T) = first offset with timestamp >= now - T. Monotone: older T, smaller offset.
  const probes = [
    { seconds: 1, offsetAt: 100n },
    { seconds: 5, offsetAt: 80n },
    { seconds: 10, offsetAt: 60n },
    { seconds: 30, offsetAt: 40n },
  ];

  it("is 0 when caught up", () => {
    expect(lagSeconds(100n, 100n, probes)).toBe(0);
  });

  it("reports the largest probe whose older records are still unconsumed", () => {
    expect(lagSeconds(99n, 100n, probes)).toBe(1); // only records newer than 1 s pending
    expect(lagSeconds(70n, 100n, probes)).toBe(5); // offsets < 80 (older than 5 s) pending, not < 60
    expect(lagSeconds(50n, 100n, probes)).toBe(10);
    expect(lagSeconds(10n, 100n, probes)).toBe(30);
  });

  it("treats offsetAt -1 (no record that new) as the end offset", () => {
    expect(lagSeconds(99n, 100n, [{ seconds: 1, offsetAt: -1n }])).toBe(1);
  });
});

describe("groupLag", () => {
  it("takes the worst partition per sample, then p95 over samples", () => {
    const rows = [
      row("loyalty", "t1", 1, "sales", 0),
      row("loyalty", "t1", 7, "sales", 1),
      row("loyalty", "t2", 2),
    ];
    const g = groupLag(rows).get("loyalty");
    expect(g).toEqual({ p95: 7, max: 7, samples: 2 });
  });
});

describe("evaluate", () => {
  const rows = [
    row("loyalty", "t1", 1),
    row("loyalty", "t2", 2),
    row("reporting", "t1", 0, "inventory"),
  ];

  it("passes when lag p95 is under 5 s and each group's consumed count equals the published count", () => {
    const v = evaluate({
      rows,
      publishedByTopic: new Map([
        ["sales", 10],
        ["inventory", 4],
      ]),
      consumedByConsumer: new Map([
        ["loyalty", 10],
        ["reporting", 4],
      ]),
      groupPrefix: "",
    });
    expect(v.ok).toBe(true);
  });

  it("fails when p95 reaches 5 s", () => {
    const v = evaluate({
      rows: [row("loyalty", "t1", 5)],
      publishedByTopic: new Map([["sales", 1]]),
      consumedByConsumer: new Map([["loyalty", 1]]),
      groupPrefix: "",
    });
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toContain("FAIL lag loyalty p95=5s");
  });

  it("fails when consumed differs from published, and strips the group prefix", () => {
    const v = evaluate({
      rows: [row("wb-loyalty", "t1", 0)],
      publishedByTopic: new Map([["sales", 10]]),
      consumedByConsumer: new Map([["loyalty", 9]]),
      groupPrefix: "wb-",
    });
    expect(v.ok).toBe(false);
    expect(v.lines).toContain("FAIL count loyalty published=10 consumed=9");
  });

  it("fails with no samples at all", () => {
    expect(
      evaluate({
        rows: [],
        publishedByTopic: new Map(),
        consumedByConsumer: new Map(),
        groupPrefix: "",
      }).ok,
    ).toBe(false);
  });
});

describe("csv", () => {
  it("round-trips rows", () => {
    const r = row("loyalty", "2026-12-25T00:00:00.000Z", 3, "sales", 12);
    expect(parseCsv(`ts,group,topic,partition,lag_s,lag_messages\n${toCsvRow(r)}\n`)).toEqual([r]);
  });
});
