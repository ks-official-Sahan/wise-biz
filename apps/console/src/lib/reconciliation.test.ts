import { describe, expect, it } from "vitest";

import { formatPrice } from "./pricing.ts";
import {
  RECON_KIND_LABEL,
  buildResolveNote,
  countText,
  dayShift,
  differenceMinor,
  differenceText,
  isDay,
  issueAmountText,
  lastImportedText,
  reconKeys,
  utcYesterday,
  withoutIssue,
} from "./reconciliation.ts";

import type { ReconCurrencyRow, ReconIssue, ReconIssuePage } from "./reconciliation.ts";

const row = (captured: number, settled: number): ReconCurrencyRow => ({
  currency: "USD",
  captured: { count: 2, minor: captured },
  settled: { count: 2, minor: settled },
  refundsSettledMinor: 0,
  issuesOpen: 0,
});

const issue = (id: string): ReconIssue => ({
  id,
  kind: "missing_capture",
  subjectId: "0190a000-0000-7000-8000-000000000009",
  intentId: null,
  expectedMinor: 500,
  settledMinor: null,
  currency: "USD",
  status: "open",
  note: null,
  resolvedAt: null,
  createdAt: "2026-12-11T10:00:00.000Z",
  version: 1,
});

describe("reconciliation days (UTC)", () => {
  it("accepts only calendar days written YYYY-MM-DD", () => {
    expect(isDay("2026-12-11")).toBe(true);
    expect(isDay("2026-02-30")).toBe(false);
    expect(isDay("11/12/2026")).toBe(false);
    expect(isDay("")).toBe(false);
  });

  it("defaults to the UTC day before now", () => {
    expect(utcYesterday(new Date("2026-01-01T00:30:00.000Z"))).toBe("2025-12-31");
  });

  it("shifts whole days across month and year ends", () => {
    expect(dayShift("2026-03-01", -1)).toBe("2026-02-28");
    expect(dayShift("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("reconciliation words and money", () => {
  it("names every issue kind in plain words", () => {
    expect(RECON_KIND_LABEL.missing_capture).toBe("Capture not settled");
    expect(RECON_KIND_LABEL.unclaimed_capture).toBe("QR payment no sale claimed");
    expect(RECON_KIND_LABEL.refund_stuck).toBe("Refund stuck at the gateway");
    expect(Object.values(RECON_KIND_LABEL)).toHaveLength(8);
  });

  it("says short or over in words, and matches when balanced", () => {
    expect(differenceMinor(row(1000, 700))).toBe(300);
    expect(differenceText(row(1000, 700))).toBe(`Settled short by ${formatPrice(300, "USD")}`);
    expect(differenceText(row(700, 1000))).toBe(`Settled over by ${formatPrice(300, "USD")}`);
    expect(differenceText(row(500, 500))).toBe("Matches");
  });

  it("shows an unknown amount as not known, never zero", () => {
    expect(issueAmountText(null, "USD")).toBe("Not known");
    expect(issueAmountText(500, null)).toBe("Not known");
    expect(issueAmountText(500, "USD")).toBe(formatPrice(500, "USD"));
  });

  it("pluralises counts and words the import time", () => {
    expect(countText(1, "payment")).toBe("1 payment");
    expect(countText(0, "payment")).toBe("0 payments");
    expect(lastImportedText(null)).toBe("Not imported yet");
    expect(lastImportedText("2026-12-11T10:00:00.000Z")).toMatch(/^Last imported /);
  });
});

describe("resolve note", () => {
  it("trims, requires text, and caps at 500 characters", () => {
    expect(buildResolveNote("  paid out  ")).toEqual({ ok: true, note: "paid out" });
    expect(buildResolveNote("   ").ok).toBe(false);
    expect(buildResolveNote("x".repeat(500)).ok).toBe(true);
    expect(buildResolveNote("x".repeat(501)).ok).toBe(false);
  });
});

describe("reconciliation cache", () => {
  it("keys every query under the tenant and separates the Open and Resolved lists", () => {
    expect(reconKeys.day("t1", "2026-12-11")).toEqual([
      "t1",
      "reconciliation",
      "day",
      "2026-12-11",
    ]);
    expect(reconKeys.issues("t1", "open")).not.toEqual(reconKeys.issues("t1", "resolved"));
    expect(reconKeys.all("t1")[0]).toBe("t1");
  });

  it("removes one issue from every page without mutating the input", () => {
    const page: ReconIssuePage = { items: [issue("a"), issue("b")], nextCursor: "b" };
    const before = { pageParams: [null], pages: [page] };
    const next = withoutIssue(before, "a");
    expect(next?.pages[0]?.items.map((i) => i.id)).toEqual(["b"]);
    expect(before.pages[0]?.items).toHaveLength(2);
    expect(withoutIssue(undefined, "a")).toBeUndefined();
  });
});
