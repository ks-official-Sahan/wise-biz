import { describe, expect, it } from "vitest";

import {
  AdjustRequest,
  CountScansCommandSchema,
  CreateGrantBody,
  PlanFeatureInput,
  PointsAdjustedV1,
  PointsReversedV1,
  ReceiveTransferCommandSchema,
  RedeemRequest,
  SetSettingsBody,
  invoiceLabel,
  offlineCap,
} from "./index.ts";

// Hand-written refinements and helpers: each rule gets one pass and one refusal.
const V7 = (n: number) => `0193f0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const meta = { deviceSeq: 1, prevHash: "AAAA", hash: "AAAA", signature: "AAAA" };
const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;

describe("billing platform bodies", () => {
  it("a plan feature cannot be unlimited and carry a limit", () => {
    expect(ok(PlanFeatureInput, { key: "users.max", enabled: true, limit: 5 })).toBe(true);
    expect(ok(PlanFeatureInput, { key: "users.max", enabled: true, unlimited: true })).toBe(true);
    expect(
      ok(PlanFeatureInput, { key: "users.max", enabled: true, unlimited: true, limit: 5 }),
    ).toBe(false);
  });

  it("a grant is not unlimited with a limit, and ends after it starts", () => {
    const g = { tenantId: "t1", key: "loyalty", source: "manual", reason: "pilot" };
    expect(ok(CreateGrantBody, g)).toBe(true);
    expect(ok(CreateGrantBody, { ...g, unlimited: true, limit: 1 })).toBe(false);
    const startsAt = "2026-12-01T00:00:00Z";
    expect(ok(CreateGrantBody, { ...g, startsAt, endsAt: "2026-12-02T00:00:00Z" })).toBe(true);
    expect(ok(CreateGrantBody, { ...g, startsAt, endsAt: startsAt })).toBe(false);
    expect(ok(CreateGrantBody, { ...g, startsAt, endsAt: null })).toBe(true);
  });

  it("settings need at least one value besides the reason", () => {
    expect(ok(SetSettingsBody, { reason: "fix", grace_days: 7 })).toBe(true);
    expect(ok(SetSettingsBody, { reason: "fix" })).toBe(false);
    expect(ok(SetSettingsBody, { reason: "fix", grace_days: 0 })).toBe(false);
  });

  it("labels invoices with a zero-padded number", () => {
    expect(invoiceLabel(42)).toBe("INV-000042");
  });
});

describe("till commands", () => {
  const scan = (id: number, qty = "1") => ({
    id: V7(id),
    variantId: V7(9),
    batchId: null,
    qty,
    scannedAt: "2026-12-01T10:00:00Z",
  });
  const count = (scans: unknown[]) => ({ countId: V7(1), operatorId: V7(2), scans, meta });

  it("count scans refuse duplicate scan ids and zero quantities", () => {
    expect(ok(CountScansCommandSchema, count([scan(3), scan(4)]))).toBe(true);
    expect(ok(CountScansCommandSchema, count([scan(3), scan(3)]))).toBe(false);
    expect(ok(CountScansCommandSchema, count([scan(3, "0.000")]))).toBe(false);
  });

  it("a transfer receipt lists each line once", () => {
    const body = (lines: number[]) => ({
      transferId: V7(1),
      operatorId: V7(2),
      version: 1,
      lines: lines.map((line) => ({ line, receivedQty: "1" })),
      meta,
    });
    expect(ok(ReceiveTransferCommandSchema, body([1, 2]))).toBe(true);
    expect(ok(ReceiveTransferCommandSchema, body([1, 1]))).toBe(false);
  });
});

describe("loyalty", () => {
  const account = { balanceAfter: 10, accountVersion: 1 };

  it("reversals and adjustments refuse a zero point delta", () => {
    const rev = { customerId: "c", kind: "earn", sourceType: "sale", sourceId: "s", ...account };
    expect(ok(PointsReversedV1.dataSchema, { ...rev, points: -5 })).toBe(true);
    expect(ok(PointsReversedV1.dataSchema, { ...rev, points: 0 })).toBe(false);
    const adj = { customerId: "c", adjustmentId: "a", ...account };
    expect(ok(PointsAdjustedV1.dataSchema, { ...adj, points: 3 })).toBe(true);
    expect(ok(PointsAdjustedV1.dataSchema, { ...adj, points: 0 })).toBe(false);
  });

  it("a redeem request gives exactly one of points or rewardId", () => {
    const r = { id: V7(1), customerId: V7(2), saleId: V7(3) };
    expect(ok(RedeemRequest, { ...r, points: 10 })).toBe(true);
    expect(ok(RedeemRequest, { ...r, rewardId: V7(4) })).toBe(true);
    expect(ok(RedeemRequest, r)).toBe(false);
    expect(ok(RedeemRequest, { ...r, points: 10, rewardId: V7(4) })).toBe(false);
  });

  it("an adjustment refuses zero points", () => {
    const a = { id: V7(1), customerId: V7(2), reason: "goodwill" };
    expect(ok(AdjustRequest, { ...a, points: -2 })).toBe(true);
    expect(ok(AdjustRequest, { ...a, points: 0 })).toBe(false);
  });

  it("offline cap: share of a non-negative balance, under the ceiling, minus pending", () => {
    const base = { bps: 5000, maxMinor: null, pointValueMinor: 10, balance: 100, pending: 0 };
    expect(offlineCap(base)).toBe(50);
    expect(offlineCap({ ...base, maxMinor: 200 })).toBe(20);
    expect(offlineCap({ ...base, balance: -40 })).toBe(0);
    expect(offlineCap({ ...base, pending: 70 })).toBe(0);
  });
});
