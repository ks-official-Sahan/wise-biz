import { toProblem } from "@wise-biz/errors";
import { describe, expect, it, vi } from "vitest";

import { requireWithinLimit } from "./limit.ts";
import { openEntitlements } from "./testing.ts";

import type { TxHandle } from "@wise-biz/db";

const tx = { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as TxHandle;
const deps = (max: number | null) => ({
  entitlements: { ...openEntitlements, limit: () => Promise.resolve(max) },
});
const run = (max: number | null, used: number, adding?: number) =>
  requireWithinLimit(tx, deps(max), "t", "terminals.max", () => Promise.resolve(used), adding);

describe("requireWithinLimit", () => {
  it("allows up to the cap, refuses beyond with an upgrade hint", async () => {
    await expect(run(2, 1)).resolves.toBeUndefined();
    await expect(run(2, 2)).rejects.toMatchObject({ code: "LIMIT_REACHED", message: /Upgrade/ });
  });
  it("names the key, the limit and the plans above it in the problem", async () => {
    const plansWith = vi.fn().mockResolvedValue(["growth"]);
    const d = { entitlements: { ...openEntitlements, limit: () => Promise.resolve(2), plansWith } };
    const err = await requireWithinLimit(tx, d, "t", "terminals.max", () =>
      Promise.resolve(2),
    ).catch((e: unknown) => e);
    expect(toProblem(err, "r").entitlement).toEqual({
      key: "terminals.max",
      limit: 2,
      plans: ["growth"],
    });
    expect(plansWith).toHaveBeenCalledWith("t", "terminals.max", 2);
  });
  it("adding 0 refuses only when already over", async () => {
    await expect(run(2, 2, 0)).resolves.toBeUndefined();
    await expect(run(2, 3, 0)).rejects.toMatchObject({ code: "LIMIT_REACHED" });
  });
  it("null and negative are unlimited", async () => {
    await expect(run(null, 999)).resolves.toBeUndefined();
    await expect(run(-1, 999)).resolves.toBeUndefined();
  });
  it("no limit port fails closed", async () => {
    await expect(
      requireWithinLimit(tx, {}, "t", "k", () => Promise.resolve(0)),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });
});
