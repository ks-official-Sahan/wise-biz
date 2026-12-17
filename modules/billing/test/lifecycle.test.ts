import { join } from "node:path";

import { createPool, migrate } from "@wise-biz/db";
import { toProblem } from "@wise-biz/errors";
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
    // "past due from the day after the due date": the due instant itself is still active
    const due = { ...s, paymentDueAt: at(7) };
    expect(nextStep(due, DEFAULT_SETTINGS, at(7))).toBeNull();
    expect(nextStep(due, DEFAULT_SETTINGS, new Date(at(8).getTime() - 1))).toBeNull();
    expect(nextStep(due, DEFAULT_SETTINGS, at(8))).toMatchObject({ to: "past_due" });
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
    expect(await run(at(13))).toMatchObject({ transitions: 0, notices: 0 });
    expect(await status(t)).toBe("trialing");
    expect((await run(at(14))).transitions).toBe(1);
    expect(await status(t)).toBe("grace");
    expect((await run(at(14))).transitions).toBe(0); // idempotent re-run
    expect(await events(t, "billing.subscription.grace")).toBe(1);
    expect(await events(t, "billing.entitlements.changed")).toBe(1);
    expect(await audits(t)).toBe(1);
  });

  it("unpaid invoice: due day D -> past due D+1 -> grace +3 -> notice 3 days before -> suspended, each told once", async () => {
    const t = await sub("active", { paymentDueAt: at(7) });
    await run(at(7)); // the due date itself: still active
    expect(await status(t)).toBe("active");
    await run(at(8));
    expect(await status(t)).toBe("past_due");
    await run(at(10));
    expect(await status(t)).toBe("past_due");
    await run(at(11));
    expect(await status(t)).toBe("grace");
    await run(at(21)); // grace day 10: before the notice
    expect(await events(t, "billing.subscription.suspension_due")).toBe(0);
    await run(at(22)); // grace day 11 = 3 days before the end
    await run(at(23));
    expect(await events(t, "billing.subscription.suspension_due")).toBe(1);
    expect(await status(t)).toBe("grace");
    await run(at(25));
    expect(await status(t)).toBe("suspended");
    await run(at(99));
    expect(await status(t)).toBe("suspended");
    expect(await events(t, "billing.subscription.past_due")).toBe(1);
    expect(await events(t, "billing.subscription.grace")).toBe(1);
    expect(await events(t, "billing.subscription.suspended")).toBe(1);
    expect(await events(t, "billing.entitlements.changed")).toBe(3);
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

describe("grant expiry", () => {
  const grant = async (t: string, endsAt: Date | null) => {
    const id = uuidv7();
    await admin.query(
      `insert into billing.entitlement_grants (tenant_id, id, key, source, reason, starts_at, ends_at)
       values ($1, $2, 'sso', 'manual', 'promo', $3, $4)`,
      [t, id, T0, endsAt],
    );
    return id;
  };
  const version = async (t: string) =>
    (
      await admin.query<{ v: number }>(
        "select entitlements_version as v from billing.subscriptions where tenant_id = $1",
        [t],
      )
    ).rows[0]?.v ?? 0;

  it("notices 14 and 3 days before, then one entitlements.changed at the end; each once per grant", async () => {
    const t = await sub("active");
    await grant(t, at(30));
    await run(at(15)); // 15 days before: nothing
    expect(await events(t, "billing.grant.expiring")).toBe(0);
    expect(await run(at(16))).toMatchObject({ grantNotices: 1, grantsLapsed: 0 }); // 14 days before
    await run(at(17));
    expect(await events(t, "billing.grant.expiring")).toBe(1);
    expect(await run(at(27))).toMatchObject({ grantNotices: 1 }); // 3 days before
    await run(at(28));
    expect(await events(t, "billing.grant.expiring")).toBe(2);
    expect(await events(t, "billing.entitlements.changed")).toBe(0);
    const v0 = await version(t);
    const end = await run(at(31));
    expect(end).toMatchObject({ grantsLapsed: 1 });
    expect(await events(t, "billing.entitlements.changed")).toBe(1);
    expect(await version(t)).toBe(v0 + 1);
    await run(at(40));
    expect(await events(t, "billing.entitlements.changed")).toBe(1);
    expect(await events(t, "billing.grant.expiring")).toBe(2);
  });

  it("a grant created inside the 14-day window gets only the nearest notice", async () => {
    const t = await sub("active");
    await grant(t, at(10)); // 10 days left: the 14-day notice
    await grant(t, at(2)); // 2 days left: only the 3-day notice, not both
    expect(await run(at(0))).toMatchObject({ grantNotices: 2 });
    expect(await events(t, "billing.grant.expiring")).toBe(2);
    expect(await run(at(0))).toMatchObject({ grantNotices: 0 });
    await run(at(8)); // the 10-day grant now has 2 days left: its 3-day notice
    expect(await events(t, "billing.grant.expiring")).toBe(3);
  });

  it("a grant already over when first seen lapses once (no notice); open-ended grants are ignored", async () => {
    const t = await sub("active");
    await grant(t, null);
    await grant(t, at(5));
    const r = await run(at(6));
    expect(r).toMatchObject({ grantNotices: 0, grantsLapsed: 1 });
    expect(await events(t, "billing.grant.expiring")).toBe(0);
  });
});

describe("what each state allows", () => {
  const store = () => createEntitlementStore({ pool: app, clock });
  it("grace refuses limited creates; suspended refuses the shift-open check", async () => {
    const t = await sub("grace");
    const tx = { query: () => Promise.resolve({ rows: [] }) };
    const deps = { entitlements: store() } as never;
    const err = await requireWithinLimit(tx as never, deps, t, "branches.max", () =>
      Promise.resolve(0),
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "LIMIT_REACHED" });
    const body = toProblem(err, "r");
    expect(body).toMatchObject({ status: 402, entitlement: { key: "branches.max", limit: 0 } });
    expect(body.entitlement?.plans).toEqual(expect.arrayContaining(["growth", "enterprise"]));
    // selling features stay on in grace
    expect(await store().isEnabled(t, "loyalty")).toBe(true);
    expect(await store().suspended(t)).toBe(false);

    const s = await sub("suspended");
    expect(await store().suspended(s)).toBe(true);
    expect(await subscriptionSuspended(admin, s)).toBe(true);
    expect(await subscriptionSuspended(admin, t)).toBe(false);
  });
});
