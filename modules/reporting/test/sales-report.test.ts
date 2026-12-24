import { describe, expect, it, vi } from "vitest";

import { salesReport } from "../src/index.ts";
import { reportRange } from "../src/sales-report.ts";

const RANGE = { from: "2026-03-01", to: "2026-03-31", groupBy: "day" as const };
const run = async (
  scope: "all" | readonly string[],
  branchId?: string,
  authorize: (b: string) => void = () => undefined,
) => {
  const query = vi.fn<(sql: string, params: unknown[]) => Promise<{ rows: never[] }>>(() =>
    Promise.resolve({ rows: [] }),
  );
  await salesReport(
    { query } as never,
    "t1",
    { ...RANGE, ...(branchId !== undefined && { branchId }) },
    scope,
    authorize,
  );
  return query.mock.calls[0]?.[1];
};

describe("salesReport branch narrowing", () => {
  it("asks for the filter as given when the caller has every branch", async () => {
    await expect(run("all")).resolves.toEqual(["t1", RANGE.from, RANGE.to, null]);
    await expect(run("all", "b1")).resolves.toEqual(["t1", RANGE.from, RANGE.to, ["b1"]]);
  });

  it("limits a branch-limited caller to their branches, authorizing each", async () => {
    const seen: string[] = [];
    await expect(run(["b1", "b2"], undefined, (b) => seen.push(b))).resolves.toEqual([
      "t1",
      RANGE.from,
      RANGE.to,
      ["b1", "b2"],
    ]);
    expect(seen).toEqual(["b1", "b2"]);
    await expect(run(["b1"], "b1")).resolves.toEqual(["t1", RANGE.from, RANGE.to, ["b1"]]);
  });

  it("does not narrow a caller without a branch scope", () => {
    expect(reportRange(RANGE, {}, () => undefined)).not.toHaveProperty("branchIds");
  });

  it("is not found with no branch at all", async () => {
    await expect(run([])).rejects.toThrow("Not found");
  });
});
