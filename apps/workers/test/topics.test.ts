import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { TOPOLOGY } from "@wise-biz/events";
import { describe, expect, it } from "vitest";

const MODULES = join(import.meta.dirname, "../../../modules");

describe("TOPOLOGY covers every emitted topic", () => {
  it("every module *_TOPIC constant (and audit.export) has a topic", () => {
    const names = new Set(TOPOLOGY.map((t) => t.name));
    const emitted = new Set<string>(["audit.export"]);
    for (const m of readdirSync(MODULES).filter((d) => !d.startsWith("_"))) {
      let src: string;
      try {
        src = readFileSync(join(MODULES, m, "src/events.ts"), "utf8");
      } catch {
        continue;
      }
      for (const x of src.matchAll(/export const \w*_TOPIC\s*=\s*"([^"]+)"/g))
        emitted.add(x[1] ?? "");
    }
    expect(emitted.size).toBeGreaterThan(10);
    expect([...emitted].filter((t) => !names.has(t))).toEqual([]);
  });
});
