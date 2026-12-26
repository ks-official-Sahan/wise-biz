import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, withTenantTx } from "@wise-biz/db";
import { toProblem } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import { PLATFORM_ADMIN_ROLE } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createEntitlementStore } from "../src/entitlement-store.ts";
import { createBillingModule } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type { CapStore } from "@wise-biz/rate-limit";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");

let db: Awaited<ReturnType<typeof testDatabase>>;
let app: pg.Pool;
let admin: pg.Pool;
let worker: pg.Pool;
let platform: pg.Pool;
let tmp: string;
const now = Date.now();
const clock = { now: () => now };
const store = () => createEntitlementStore({ pool: app, clock, ttlMs: 3_600_000 });

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "billing-snapshots-"));
  // Billing needs only the base tenancy tables (up to the billing role backfill); later tenancy files are not its concern.
  const tdir = join(tmp, "tenancy");
  await mkdir(tdir);
  for (const f of (await readdir(join(root, "tenancy", "migrations"))).filter((n) => n < "0020"))
    await copyFile(join(root, "tenancy", "migrations", f), join(tdir, f));
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: join(root, "infra", "migrations") },
    { module: "audit", dir: join(root, "audit", "migrations") },
    { module: "tenancy", dir: tdir },
    { module: "billing", dir: join(root, "billing", "migrations") },
  ]);
  app = createPool(db.url("app"));
  admin = createPool(db.url("admin"));
  worker = createPool(db.url("worker"));
  platform = createPool(db.url("platform"));
}, 120_000);

afterAll(async () => {
  await Promise.all([app.end(), admin.end(), worker.end(), platform.end()]);
  await db.drop();
  await rm(tmp, { recursive: true, force: true });
});

/** Tenant + subscription, as the platform would find it. */
async function tenant(opts: { status?: string; trialDays?: number; plan?: string } = {}) {
  const id = uuidv7();
  await withTenantTx(app, { tenantId: id, requestId: "t" }, (tx) =>
    tx.query("insert into tenancy.tenants (tenant_id, name) values ($1, 'T')", [id]),
  );
  await admin.query(
    `insert into billing.subscriptions (tenant_id, id, plan_id, status, trial_ends_at, created_at)
     values ($1, $2, $3, $4, now() + make_interval(days => $5), now())`,
    [
      id,
      uuidv7(),
      opts.plan ?? "01a27a53-b3be-745c-98a5-4ea7f017e1ae",
      opts.status ?? "trialing",
      opts.trialDays ?? 14,
    ],
  );
  return id;
}

// A getter: the pool only exists after beforeAll.
/** Stands in for Redis: each test may swap it. The real script is tested in apps/api. */
let cap: CapStore["take"] = () => Promise.resolve(0);
const billing = createBillingModule({
  writeCap: { take: (buckets, cost) => cap(buckets, cost) },
  get platformPool() {
    return platform;
  },
});
function appFor(roles: string[], ents = store(), mod = billing) {
  const a = new OpenAPIHono<AppEnv>();
  const userId = uuidv7();
  a.use("*", async (c, next) => {
    c.set("requestId", "r");
    c.set("auth", {
      kind: "user",
      userId,
      sessionId: uuidv7(),
      tenantId: null,
      roles,
      branchScope: [],
      permissionsVersion: 0,
    });
    await next();
  });
  mod.routes(a, { pool: app, clock, ids: { uuidv7 }, entitlements: ents });
  a.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  return a;
}
const staff = () => appFor([PLATFORM_ADMIN_ROLE]);
const send = (
  a: OpenAPIHono<AppEnv>,
  method: string,
  path: string,
  body?: unknown,
  key: string = uuidv7(),
) =>
  a.request(`/v1/platform/billing${path}`, {
    method,
    headers: { "content-type": "application/json", "idempotency-key": key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const audit = async (t: string) =>
  (
    await admin.query<{ action: string }>(
      "select action from audit.audit_log where tenant_id = $1 order by at",
      [t],
    )
  ).rows.map((r) => r.action);
const TRIAL = "/trial/extend";
async function subscription(t: string) {
  const r = await admin.query<{ ends: string; version: number; status: string }>(
    "select trial_ends_at::text as ends, entitlements_version as version, status from billing.subscriptions where tenant_id = $1",
    [t],
  );
  if (!r.rows[0]) throw new Error("no subscription");
  return r.rows[0];
}
const counts = async (t: string) => {
  const r = await admin.query<{ snapshots: number; audit: number; events: number; keys: number }>(
    `select (select count(*)::int from audit.snapshots where tenant_id = $1) as snapshots,
            (select count(*)::int from audit.audit_log where tenant_id = $1) as audit,
            (select count(*)::int from infra.outbox where tenant_id = $1) as events,
            (select count(*)::int from infra.idempotency_keys
              where tenant_id = '00000000-0000-0000-0000-000000000000') as keys`,
    [t],
  );
  if (!r.rows[0]) throw new Error("no counts");
  return r.rows[0];
};
const extend = async (t: string, days = 3, key = uuidv7()) => {
  const res = await send(staff(), "POST", TRIAL, { tenantId: t, days, reason: "goodwill" }, key);
  expect(res.status).toBe(200);
  return (await res.json()) as { trialEndsAt: string; version: number; snapshotId: string };
};
const restore = (tenantId: string, snapshotId: string, a = staff(), key = uuidv7()) =>
  send(a, "POST", "/restore", { tenantId, snapshotId, reason: "undo" }, key);
const restored = async (tenantId: string, snapshotId: string) => {
  const res = await restore(tenantId, snapshotId);
  expect(res.status).toBe(200);
  return (await res.json()) as { snapshotId: string; version: number };
};

describe("trial extend writes a snapshot", () => {
  it("with the audit row and event, and keys are scoped to the actor", async () => {
    const t = await tenant();
    const key = uuidv7();
    const before = await counts(t);
    const first = await extend(t, 3, key);
    const again = await send(
      staff(),
      "POST",
      TRIAL,
      { tenantId: t, days: 3, reason: "goodwill" },
      key,
    );
    // staff() is a new actor each time: their use of the key is their own request, as before.
    expect(again.status).toBe(200);
    const after = await counts(t);
    expect(after.snapshots - before.snapshots).toBe(2);
    // Each extension: one audit row, and the subscription.changed + entitlements.changed pair.
    expect(after.audit - before.audit).toBe(2);
    expect(after.events - before.events).toBe(4);
    const link = await admin.query<{ n: number }>(
      `select count(*)::int as n from audit.snapshots s join audit.audit_log a
         on a.tenant_id = s.tenant_id and a.at = s.audit_at and a.public_id = s.audit_public_id
        where s.id = $1 and a.action = 'billing.trial.extended' and a.after->>'snapshotId' = s.id::text`,
      [first.snapshotId],
    );
    expect(link.rows[0]?.n).toBe(1);
  });

  it("replays for the same actor and key; the same key for another tenant is a new request", async () => {
    const [t1, t2] = [await tenant(), await tenant()];
    const a = staff();
    const key = uuidv7();
    const body = { tenantId: t1, days: 2, reason: "r" };
    const first = await send(a, "POST", TRIAL, body, key);
    const second = await send(a, "POST", TRIAL, body, key);
    expect(second.headers.get("idempotency-replayed")).toBe("true");
    expect(await second.text()).toBe(await first.text());
    expect((await counts(t1)).snapshots).toBe(1);
    expect((await send(a, "POST", TRIAL, { ...body, days: 1 }, key)).status).toBe(422);
    expect((await send(a, "POST", TRIAL, { ...body, tenantId: t2 }, key)).status).toBe(200);
  });

  it.each(["audit.snapshots", "audit.audit_log", "infra.outbox", "infra.idempotency_keys"])(
    "rolls everything back when %s fails",
    async (table) => {
      const t = await tenant();
      const [row, n] = [await subscription(t), await counts(t)];
      await admin.query(`create or replace function public.boom() returns trigger language plpgsql as
        $$ begin raise exception 'boom'; end $$`);
      await admin.query(
        `create trigger boom before insert on ${table} for each row execute function public.boom()`,
      );
      try {
        const res = await send(staff(), "POST", TRIAL, { tenantId: t, days: 1, reason: "r" });
        expect(res.status).toBe(500);
      } finally {
        await admin.query(`drop trigger boom on ${table}`);
      }
      expect(await subscription(t)).toEqual(row);
      expect(await counts(t)).toEqual(n);
    },
  );
});

describe("restore", () => {
  it("returns the old trial end, can be restored in turn, and only raises the version", async () => {
    const t = await tenant();
    const original = await subscription(t);
    const x = await extend(t);
    const extended = await subscription(t);

    const back = await restored(t, x.snapshotId);
    expect((await subscription(t)).ends).toBe(original.ends); // to the microsecond
    const forth = await restored(t, back.snapshotId);
    expect((await subscription(t)).ends).toBe(extended.ends);
    expect([original.version, extended.version, back.version, forth.version]).toEqual(
      [0, 1, 2, 3].map((i) => original.version + i),
    );
    expect(await audit(t)).toEqual([
      "billing.trial.extended",
      "billing.snapshot.restored",
      "billing.snapshot.restored",
    ]);
    expect(await counts(t)).toMatchObject({ snapshots: 3 });
    const from = await admin.query<{ restored_from: string | null }>(
      "select restored_from from audit.snapshots where id = $1",
      [back.snapshotId],
    );
    expect(from.rows[0]?.restored_from).toBe(x.snapshotId);
  });

  it("reports a conflict and writes nothing when the row changed since", async () => {
    const t = await tenant();
    const x = await extend(t);
    await extend(t);
    const [row, n] = [await subscription(t), await counts(t)];
    const res = await restore(t, x.snapshotId);
    expect(res.status).toBe(409);
    const problem = (await res.json()) as { code: string; errors: unknown };
    expect(problem.code).toBe("CONFLICT");
    // Keys and field names, never row values.
    expect(problem.errors).toEqual([
      { path: "subscription", message: "changed since the snapshot: trial_ends_at" },
    ]);
    expect(JSON.stringify(problem)).not.toMatch(/\d{4}-\d\d-\d\d/);
    expect(await subscription(t)).toEqual(row);
    expect(await counts(t)).toEqual(n);
  });

  it("audits keys and field names only, and leaves the extend's dates in its own row", async () => {
    const t = await tenant();
    const x = await extend(t);
    const back = await restored(t, x.snapshotId);
    const rows = await admin.query<{ action: string; before: unknown; after: object }>(
      "select action, before, after from audit.audit_log where tenant_id = $1 order by at",
      [t],
    );
    const [extended, restore_] = rows.rows;
    expect(extended?.before).toMatchObject({ trialEndsAt: expect.any(String) as unknown });
    expect(extended?.after).toMatchObject({ trialEndsAt: x.trialEndsAt, days: 3 });
    expect(restore_?.before).toBeNull();
    expect(restore_?.after).toEqual({
      rows: [{ key: "subscription", fields: ["trial_ends_at"] }],
      restoredFrom: x.snapshotId,
      snapshotId: back.snapshotId,
      snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    });
  });

  const refused = async (t: string, snapshotId: string, status: number) => {
    const [row, n] = [await subscription(t), await counts(t)];
    const res = await restore(t, snapshotId);
    expect(res.status).toBe(status);
    expect(await subscription(t)).toEqual(row);
    expect(await counts(t)).toEqual(n);
    return res.json() as Promise<{ code: string; detail: string }>;
  };

  it("refuses once the tenant is no longer on a trial", async () => {
    const t = await tenant();
    const x = await extend(t);
    await admin.query("update billing.subscriptions set status = 'active' where tenant_id = $1", [
      t,
    ]);
    const problem = await refused(t, x.snapshotId, 409);
    expect(problem).toMatchObject({ code: "CONFLICT" });
    expect(problem.detail).toContain("trial");
  });

  it("refuses a before-image beyond the trial cap", async () => {
    const t = await tenant();
    const x = await extend(t);
    // The cap counts from created_at: moved back, the old trial end (day 14) is now past day 30.
    await admin.query(
      "update billing.subscriptions set created_at = created_at - interval '20 days' where tenant_id = $1",
      [t],
    );
    expect(await refused(t, x.snapshotId, 409)).toMatchObject({ code: "CONFLICT" });
  });

  it.each([{}, { trial_ends_at: null }, { trial_ends_at: "soon" }])(
    "writes nothing from a linked snapshot with the before-image %j",
    async (before) => {
      const t = await tenant();
      const x = await extend(t);
      const stored = await admin.query<{ payload: Buffer }>(
        "select payload from audit.snapshots where id = $1",
        [x.snapshotId],
      );
      const data = JSON.parse(
        gunzipSync(stored.rows[0]?.payload ?? Buffer.alloc(0)).toString(),
      ) as {
        rows: { before: unknown }[];
      };
      for (const r of data.rows) r.before = before;
      const payload = gzipSync(JSON.stringify(data));
      const c = await admin.connect();
      try {
        await c.query("set session_replication_role = replica");
        await c.query("update audit.snapshots set payload = $2 where id = $1", [
          x.snapshotId,
          payload,
        ]);
        await c.query(
          `update audit.audit_log set after = jsonb_set(after, '{snapshotHash}', to_jsonb(encode(sha256($2), 'hex')))
            where public_id = $1`,
          [x.snapshotId, payload],
        );
        await c.query("set session_replication_role = origin");
      } finally {
        c.release();
      }
      await refused(t, x.snapshotId, 500);
    },
  );

  it("ignores an unrelated change that only bumps the version", async () => {
    const t = await tenant();
    const original = await subscription(t);
    const x = await extend(t);
    await admin.query(
      "update billing.subscriptions set entitlements_version = entitlements_version + 5, updated_at = now() where tenant_id = $1",
      [t],
    );
    const res = await restored(t, x.snapshotId);
    expect(res.version).toBe(original.version + 7);
    expect((await subscription(t)).ends).toBe(original.ends);
  });

  it("lets exactly one of two concurrent restores win", async () => {
    const t = await tenant();
    const x = await extend(t);
    const res = await Promise.all([restore(t, x.snapshotId), restore(t, x.snapshotId)]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await counts(t)).snapshots).toBe(2);
  });

  it("refuses unknown ids, other tenants' snapshots, unlisted kinds and a tampered link", async () => {
    const [t, other] = [await tenant(), await tenant()];
    const x = await extend(t);
    expect((await restore(t, uuidv7())).status).toBe(404);
    expect((await restore(other, x.snapshotId)).status).toBe(404);
    const row = await subscription(t);
    for (const change of ["kind = 'audit.log'", "audit_public_id = uuidv7()"]) {
      const y = await extend(t, 1);
      const c = await admin.connect();
      try {
        await c.query("set session_replication_role = replica");
        await c.query(`update audit.snapshots set ${change} where id = $1`, [y.snapshotId]);
        await c.query("set session_replication_role = origin");
      } finally {
        c.release();
      }
      expect((await restore(t, y.snapshotId)).status).toBe(404);
    }
    expect((await subscription(t)).ends > row.ends).toBe(true);
    expect((await counts(t)).snapshots).toBe(3);
  });

  it("is 404 for non-admins, whatever the body", async () => {
    const t = await tenant();
    const x = await extend(t);
    const outsider = appFor(["owner"]);
    expect((await restore(t, x.snapshotId, outsider)).status).toBe(404);
    expect((await send(outsider, "POST", "/restore", { junk: 1 })).status).toBe(404);
    expect((await counts(t)).snapshots).toBe(1);
  });

  it("accepts an all-blank reason and caps the actor-scoped key, as the route did before", async () => {
    const t = await tenant();
    const body = { tenantId: t, days: 1, reason: " " };
    expect((await send(staff(), "POST", TRIAL, body)).status).toBe(200);
    expect((await send(staff(), "POST", TRIAL, body, "k".repeat(219))).status).toBe(422);
  });

  it("needs a key and a reason", async () => {
    const t = await tenant();
    const x = await extend(t);
    const noReason = await send(staff(), "POST", "/restore", {
      tenantId: t,
      snapshotId: x.snapshotId,
    });
    expect(noReason.status).toBe(422);
    const noKey = await staff().request("/v1/platform/billing/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: t, snapshotId: x.snapshotId, reason: "r" }),
    });
    expect(noKey.status).toBe(422);
  });

  it("locks and updates the subscription through a tenant_id index", async () => {
    const t = await tenant();
    const c = await platform.connect();
    try {
      await c.query("begin");
      await c.query("set local enable_seqscan = off");
      await c.query("select set_config('app.tenant_id', $1, true)", [t]);
      for (const sql of [
        "select trial_ends_at from billing.subscriptions where tenant_id = $1 for update",
        "update billing.subscriptions set trial_ends_at = trial_ends_at where tenant_id = $1",
      ]) {
        const r = await c.query<{ "QUERY PLAN": string }>(`explain ${sql}`, [t]);
        expect(r.rows.map((x) => x["QUERY PLAN"]).join("\n")).toMatch(
          /Index Scan using subscriptions_(tenant_uq|plan_idx)/,
        );
      }
      await c.query("rollback");
    } finally {
      c.release();
    }
  });
});

describe("write guard", () => {
  const flag = (enabled: boolean) =>
    admin.query("update infra.platform_flags set enabled = $1 where key = 'platform_writes'", [
      enabled,
    ]);
  afterEach(async () => {
    cap = () => Promise.resolve(0);
    await flag(true);
  });

  /** Both snapshotted commands are refused and nothing is written. */
  async function refused(status: number, code: string, arrange: () => unknown) {
    const t = await tenant();
    const x = await extend(t);
    await arrange();
    const [row, n] = [await subscription(t), await counts(t)];
    for (const res of [
      await send(staff(), "POST", TRIAL, { tenantId: t, days: 1, reason: "r" }),
      await restore(t, x.snapshotId),
    ]) {
      expect(res.status).toBe(status);
      expect((await res.json()) as object).toMatchObject({ code });
    }
    expect(await subscription(t)).toEqual(row);
    expect(await counts(t)).toEqual(n);
  }

  it("refuses when the switch is off", () => refused(409, "CONFLICT", () => flag(false)));

  it("treats a missing flag as off", async () => {
    await refused(409, "CONFLICT", () => admin.query("delete from infra.platform_flags"));
    await admin.query(
      "insert into infra.platform_flags (key, enabled) values ('platform_writes', true)",
    );
  });

  it("refuses over the cap", () =>
    refused(429, "RATE_LIMITED", () => {
      cap = () => Promise.resolve(1000);
    }));

  it("says when to retry over the cap", async () => {
    const t = await tenant();
    cap = () => Promise.resolve(1500);
    const res = await send(staff(), "POST", TRIAL, { tenantId: t, days: 1, reason: "r" });
    expect(res.headers.get("retry-after")).toBe("2");
  });

  it("refuses when Redis fails", () =>
    refused(503, "RATE_LIMIT_UNAVAILABLE", () => {
      cap = () => Promise.reject(new Error("down"));
    }));

  it("refuses when Redis does not answer", () =>
    refused(503, "RATE_LIMIT_UNAVAILABLE", () => {
      cap = () => new Promise<never>(() => undefined);
    }));

  it("charges one per write, to the acting admin and the global bucket", async () => {
    const t = await tenant();
    const seen: [string[], number][] = [];
    cap = (buckets, cost) => {
      seen.push([buckets.map((b) => b.key), cost]);
      return Promise.resolve(0);
    };
    await extend(t);
    expect(seen).toEqual([
      [[expect.stringMatching(/^rl:platform-write:admin:/), "rl:platform-write:global"], 1],
    ]);
  });

  it("makes a flip wait for an in-flight trial extend", async () => {
    const t = await tenant();
    const blocked = async () =>
      (
        await admin.query<{ query: string }>(
          "select query from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
        )
      ).rows.map((r) => r.query);
    const holder = await admin.connect();
    try {
      // Stops the extension after its guard, before it commits.
      await holder.query("begin");
      await holder.query("lock table audit.audit_log in share mode");
      const request = Promise.resolve(
        send(staff(), "POST", TRIAL, { tenantId: t, days: 1, reason: "r" }),
      );
      await vi.waitFor(async () => {
        expect(await blocked()).toHaveLength(1);
      });
      let flipped = false;
      const flip = flag(false).then(() => {
        flipped = true;
      });
      await vi.waitFor(async () => {
        expect(await blocked()).toContainEqual(
          expect.stringMatching(/update infra\.platform_flags/),
        );
      });
      expect(flipped).toBe(false);
      await holder.query("commit");
      expect((await request).status).toBe(200);
      await flip;
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  it("replays a completed command without the switch or the cap", async () => {
    const t = await tenant();
    const [a, key] = [staff(), uuidv7()];
    const body = { tenantId: t, days: 2, reason: "r" };
    const first = await (await send(a, "POST", TRIAL, body, key)).text();
    await flag(false);
    cap = () => Promise.reject(new Error("must not be called"));
    const again = await send(a, "POST", TRIAL, body, key);
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(await again.text()).toBe(first);
  });

  it("refuses when no limiter is wired", async () => {
    const t = await tenant();
    const bare = createBillingModule({
      get platformPool() {
        return platform;
      },
    });
    const res = await send(appFor([PLATFORM_ADMIN_ROLE], store(), bare), "POST", TRIAL, {
      tenantId: t,
      days: 1,
      reason: "r",
    });
    expect(res.status).toBe(503);
    expect((await counts(t)).snapshots).toBe(0);
  });
});
