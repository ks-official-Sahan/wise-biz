import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { OTEL_INSTRUMENTS } from "../src/metrics.ts";

const rules = readFileSync(
  join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "infra",
    "observability",
    "alerts",
    "event-bus.rules.yml",
  ),
  "utf8",
);

describe("event bus alert rules", () => {
  it("every metric an alert expression reads is an exported instrument (bridge naming)", () => {
    const exported = new Set(
      OTEL_INSTRUMENTS.map((i) => i.name.replaceAll(".", "_") + (i.unit === "s" ? "_seconds" : "")),
    );
    const used = [...rules.matchAll(/\bwb_[a-z_]+/g)].map((m) => m[0].replace(/_bucket$/, ""));
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(exported.has(name), name).toBe(true);
  });

  it("defines the three thresholds from the ticket", () => {
    expect(rules).toMatch(/wb_consumer_lag_seconds_bucket\[5m\]\)\)\) > 5/);
    expect(rules).toMatch(/max\(wb_relay_lag_seconds\) > 30/);
    expect(rules).toMatch(/max by \(consumer\) \(wb_dead_letters_open offset 15m\) or .*> 0/);
  });
});
