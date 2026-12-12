/**
 * Wall-clock budgets (p95 latency, lookups) hold on the reference hardware (the P1-16 device gate and a dev machine).
 * A shared CI runner with durable fsync and parallel tasks is several times slower, so there the numbers are printed and
 * the budget is not asserted; the randomized chaos run also shrinks. Set WB_PERF=1 to force the full budgets anywhere.
 * Coverage instrumentation slows the measured code too, so `pnpm test` asserts budgets in a second, uninstrumented
 * run (`vitest run --mode timed`), not in the coverage run.
 */
const referenceHardware = process.env.WB_PERF === "1" || process.env.CI === undefined;
// Vitest defines import.meta.env at run time; this package does not load vite/client types.
const mode = (import.meta as ImportMeta & { env: { MODE: string } }).env.MODE;
export const enforceBudgets = referenceHardware && mode === "timed";
export const chaosRuns = referenceHardware ? 1000 : 150;
/** Asserts `actual < limit` where budgets are enforced. */
export function withinBudget(
  actual: number,
  limit: number,
  expectFn: (v: number) => { toBeLessThan(n: number): void },
): void {
  if (enforceBudgets) expectFn(actual).toBeLessThan(limit);
}
