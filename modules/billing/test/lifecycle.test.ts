import { join } from "node:path";

import { createPool, migrate } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { requireWithinLimit } from "@wise-biz/module-kit";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEntitlementStore } from "../src/entitlement-store.ts";
import {
  DEFAULT_SETTINGS,
  nextStep,
  runLifecycle,
  subscriptionSuspended,
} from "../src/lifecycle.ts";

import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");
const GROWTH = "01a27a53-b485-7363-8b2b-f12dcf61b0ec";
const DAY = 86_400_000;
const T0 = new Date("2026-12-01T00:00:00Z");
const at = (days: number) => new Date(T0.getTime() + days * DAY);

let worker: pg.Pool;
let admin: pg.Pool;
let app: pg.Pool;
let drop: () => Promise<void>;
let now = T0;
const clock = { now: () => now.getTime() };

beforeAll(async () => {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "audit", dir: dir("audit") },
    { module: "tenancy", dir: dir("tenancy") },
    { module: "billing", dir: dir("billing") },
  ]);
  worker = createPool(db.url("worker"));
  admin = createPool(db.url("admin"));
  app = createPool(db.url("app"));
  drop = async () => {
    await Promise.all([worker.end(), admin.end(), app.end()]);
    await db.drop();
  };
}, 120_000);
afterAll(async () => {
  await drop();
});

const run = (t: Date) => {
  now = t;
  return runLifecycle({ pool: worker, ids: { uuidv7 }, now: () => t });
};

async function sub(
  status: string,
  o: { trialEndsAt?: Date; paymentDueAt?: Date; statusSince?: Date } = {},
): Promise<string> {
  const tenant = uuidv7();
  await admin.query(
    `insert into billing.subscriptions (tenant_id, id, plan_id, status, trial_ends_at, payment_due_at, status_since)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      tenant,
      uuidv7(),
      GROWTH,
      status,
      o.trialEndsAt ?? null,
      o.paymentDueAt ?? null,
      o.statusSince ?? T0,
    ],
  );
  return tenant;
}
const status = async (t: string) =>
  (
    await admin.query<{ status: string }>(
      "select status from billing.subscriptions where tenant_id = $1",
      [t],
    )
  ).rows[0]?.status;
const events = async (t: string, type: string) =>
  (await admin.query("select 1 from infra.outbox where tenant_id = $1 and type = $2", [t, type]))
    .rowCount;
const audits = async (t: string) =>
  (await admin.query("select 1 from audit.audit_log where tenant_id = $1", [t])).rowCount;

describe("nextStep (pure)", () => {
  const s = {
    status: "active",
    trialEndsAt: null,
    paymentDueAt: null,
    statusSince: T0,
    noticeSentAt: null,
  } as const;
  it("moves nothing before its time and exactly one step at it", () => {
    expect(
      nextStep({ ...s, status: "trialing", trialEndsAt: at(14) }, DEFAULT_SETTINGS, at(13)),
    ).toBeNull();
    expect(
      nextStep({ ...s, status: "trialing", trialEndsAt: at(14) }, DEFAULT_SETTINGS, at(14)),
    ).toMatchObject({ to: "grace" });
    expect(nextStep({ ...s, status: "past_due" }, DEFAULT_SETTINGS, at(3))).toMatchObject({
      to: "grace",
    });
    expect(nextStep({ ...s, status: "grace" }, DEFAULT_SETTINGS, at(10))).toBeNull();
    expect(nextStep({ ...s, status: "grace" }, DEFAULT_SETTINGS, at(11))).toMatchObject({
      kind: "notice",
    });
    expect(
      nextStep({ ...s, status: "grace", noticeSentAt: at(11) }, DEFAULT_SETTINGS, at(13)),
    ).toBeNull();
    expect(nextStep({ ...s, status: "grace" }, DEFAULT_SETTINGS, at(14))).toMatchObject({
      to: "suspended",
    });
    expect(nextStep({ ...s, status: "suspended" }, DEFAULT_SETTINGS, at(999))).toBeNull();
  });
});

describe("lifecycle job", () => {
  it("trial end without a plan goes straight to grace, once", async () => {
    const t = await sub("trialing", { trialEndsAt: at(14) });
    expect(await run(at(13))).toEqual({ transitions: 0, notices: 0 });
    expect(await status(t)).toBe("trialing");
    expect((await run(at(14))).transitions).toBe(1);
    expect(await status(t)).toBe("grace");
    expect((await run(at(14))).transitions).toBe(0); // idempotent re-run
    expect(await events(t, "billing.subscription.status_changed")).toBe(1);
    expect(await events(t, "billing.entitlements.changed")).toBe(1);
    expect(await audits(t)).toBe(1);
  });

  it("unpaid invoice: active -> past_due -> grace -> notice 3 days before -> suspended, each told once", async () => {
    const t = await sub("active", { paymentDueAt: at(7) });
    await run(at(6));
    expect(await status(t)).toBe("active");
    await run(at(7));
    expect(await status(t)).toBe("past_due");
    await run(at(9));
    expect(await status(t)).toBe("past_due");
    await run(at(10));
    expect(await status(t)).toBe("grace");
    await run(at(20)); // grace day 10: before the notice
    expect(await events(t, "billing.subscription.suspension_due")).toBe(0);
    await run(at(21)); // grace day 11 = 3 days before the end
    await run(at(22));
    expect(await events(t, "billing.subscription.suspension_due")).toBe(1);
    expect(await status(t)).toBe("grace");
    await run(at(24));
    expect(await status(t)).toBe("suspended");
    await run(at(99));
    expect(await status(t)).toBe("suspended");
    expect(await events(t, "billing.subscription.status_changed")).toBe(3);
    expect(await audits(t)).toBe(4); // 3 transitions + 1 notice
  });

  it("settings are rows, not constants: a shorter grace suspends sooner", async () => {
    await admin.query("update billing.settings set value = 2 where key = 'grace_days'");
    try {
      const t = await sub("grace", { statusSince: T0 });
      await run(at(2));
      expect(await status(t)).toBe("suspended");
    } finally {
      await admin.query("update billing.settings set value = 14 where key = 'grace_days'");
    }
  });
});

describe("what each state allows", () => {
  const store = () => createEntitlementStore({ pool: app, clock });
  it("grace refuses limited creates; suspended refuses the shift-open check", async () => {
    const t = await sub("grace");
    const tx = { query: () => Promise.resolve({ rows: [] }) };
    const deps = { entitlements: store() } as never;
    await expect(
      requireWithinLimit(tx as never, deps, t, "branches.max", () => Promise.resolve(0)),
    ).rejects.toMatchObject({ code: "LIMIT_REACHED" });
    // selling features stay on in grace
    expect(await store().isEnabled(t, "loyalty")).toBe(true);
    expect(await store().suspended?.(t)).toBe(false);

    const s = await sub("suspended");
    expect(await store().suspended?.(s)).toBe(true);
    expect(await subscriptionSuspended(admin, s)).toBe(true);
    expect(await subscriptionSuspended(admin, t)).toBe(false);
  });
});
