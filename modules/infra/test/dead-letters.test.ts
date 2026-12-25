import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, findPlatformPolicyRoleLeaks, migrate, withTenantTx } from "@wise-biz/db";
import { toProblem } from "@wise-biz/errors";
import { defineConsumer } from "@wise-biz/events";
import { uuidv7 } from "@wise-biz/ids";
import { PLATFORM_ADMIN_ROLE } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createInfraModule, runDeadLetterReplays } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");
let db: Awaited<ReturnType<typeof testDatabase>>;
let app: pg.Pool;
let admin: pg.Pool;
let worker: pg.Pool;
let platform: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: join(root, "infra", "migrations") },
    { module: "audit", dir: join(root, "audit", "migrations") },
  ]);
  app = createPool(db.url("app"));
  admin = createPool(db.url("admin"));
  worker = createPool(db.url("worker"));
  platform = createPool(db.url("platform"));
}, 120_000);

afterAll(async () => {
  await Promise.all([app.end(), admin.end(), worker.end(), platform.end()]);
  await db.drop();
});

// A getter: the pool only exists after beforeAll.
const mod = createInfraModule({
  get platformPool() {
    return platform;
  },
});
function appFor(roles: string[]) {
  const userId = uuidv7(); // stable per app: idempotency keys are scoped to the actor
  const a = new OpenAPIHono<AppEnv>();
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
  mod.routes(a, {
    get pool() {
      return app;
    },
    clock: { now: () => Date.now() },
    ids: { uuidv7 },
  });
  a.onError((err, c) => {
    const p = toProblem(err, "r");
    return c.json(p, p.status as 404);
  });
  return a;
}
const staff = appFor([PLATFORM_ADMIN_ROLE]);
const nobody = appFor(["owner"]);
const call = (
  a: OpenAPIHono<AppEnv>,
  method: string,
  path: string,
  body?: unknown,
  key: string | null = `k-${uuidv7()}`,
) =>
  a.request(`/v1/platform/dead-letters${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(method === "POST" && key !== null ? { "idempotency-key": key } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
let seq = 0;
async function park(
  tenantId: string,
  consumer: string,
  over: { type?: string | null; payload?: unknown; failedAt?: string } = {},
) {
  const id = uuidv7();
  const eventId = uuidv7();
  const type = over.type === undefined ? "test.thing.happened" : over.type;
  await admin.query(
    `insert into infra.dead_letters (tenant_id, id, consumer, event_id, error, attempts, payload,
       topic, key, type, version, headers, event_created_at, failed_at)
     values ($1,$2,$3,$4,'boom',3,$5::jsonb,$6,'k',$7,1,'{}'::jsonb, now(), $8::timestamptz)`,
    [
      tenantId,
      id,
      consumer,
      eventId,
      JSON.stringify(over.payload ?? { secret: "card-4242" }),
      type === null ? null : "t",
      type,
      over.failedAt ?? new Date(Date.now() - 1000 * (1000 - seq++)).toISOString(),
    ],
  );
  return { id, eventId };
}
const row = async (t: string, id: string) =>
  (
    await admin.query<{ status: string; replay_requested_at: Date | null; error: string }>(
      "select status, replay_requested_at, error from infra.dead_letters where tenant_id=$1 and id=$2",
      [t, id],
    )
  ).rows[0];
const audits = async (t: string) =>
  (
    await admin.query<{ action: string; after: unknown; reason: string }>(
      "select action, after, reason from audit.audit_log where tenant_id = $1 order by at, id",
      [t],
    )
  ).rows;

describe("access", () => {
  it("404 for non-staff on every route, before body validation", async () => {
    const t = uuidv7();
    for (const [m, p, b] of [
      ["GET", "", undefined],
      ["GET", `/${t}/${uuidv7()}`, undefined],
      ["POST", "/replay", { nonsense: true }],
      ["POST", "/discard", "not json"],
    ] as const)
      expect((await call(nobody, m, p, b)).status).toBe(404);
  });

  it("wb_app outside a platform tx reads nothing", async () => {
    const t = uuidv7();
    await park(t, "c1");
    await expect(
      withTenantTx(app, { tenantId: t, requestId: "x" }, (tx) =>
        tx.query("select 1 from infra.dead_letters"),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("list and detail", () => {
  it("filters, keyset-pages, never lists payloads, and detail shows it (audited)", async () => {
    const t = uuidv7();
    const other = uuidv7();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await park(t, i % 2 ? "ca" : "cb")).id);
    await park(other, "ca");
    await park(t, "cb", { type: "other.type" });
    const q = (s: string) => call(staff, "GET", `?tenantId=${t}${s}`);

    const p1 = (await (await q("&limit=3")).json()) as {
      items: { id: string }[];
      nextCursor: string;
    };
    expect(p1.items).toHaveLength(3);
    const p2 = (await (await q(`&limit=3&after=${p1.nextCursor}`)).json()) as {
      items: { id: string }[];
      nextCursor: string | null;
    };
    expect(p2.items).toHaveLength(3);
    expect(p2.nextCursor).toBeNull();
    const seen = [...p1.items, ...p2.items].map((i) => i.id);
    expect(new Set(seen).size).toBe(6);

    const byType = (await (await q("&type=other.type")).json()) as { items: unknown[] };
    expect(byType.items).toHaveLength(1);
    const byConsumer = (await (await q("&consumer=ca")).json()) as { items: unknown[] };
    expect(byConsumer.items).toHaveLength(2);
    expect(JSON.stringify(p1)).not.toContain("card-4242");

    expect((await q("&after=garbage")).status).toBe(422);
    expect((await q("&status=nope")).status).toBe(422);

    const res = await call(staff, "GET", `/${t}/${ids[0] ?? ""}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { payload: { secret: string } }).payload.secret).toBe(
      "card-4242",
    );
    expect((await audits(t)).map((a) => a.action)).toContain("infra.dead_letter.viewed");
    expect(JSON.stringify(await audits(t))).not.toContain("card-4242");
    expect((await call(staff, "GET", `/${t}/${uuidv7()}`)).status).toBe(404);
  });

  it("list query uses an index, not a seq scan over a big table", async () => {
    const t = uuidv7();
    await admin.query(
      `insert into infra.dead_letters (tenant_id, id, consumer, event_id, error, attempts, payload, type)
       select $1, gen_random_uuid(), 'c', gen_random_uuid(), 'e', 1, '{}', 't' from generate_series(1, 3000)`,
      [t],
    );
    await admin.query("analyze infra.dead_letters");
    const plan = await admin.query<{ "QUERY PLAN": string }>(
      `explain select tenant_id, id from infra.dead_letters where tenant_id = $1 and status = 'open'
        order by failed_at desc, id desc limit 51`,
      [t],
    );
    expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toMatch(
      /Index (Only )?Scan using dead_letters_(tenant_status|failed)_idx/,
    );
  });
});

describe("replay and discard", () => {
  it("replay request is audited per tenant with reason and count, no payload", async () => {
    const t = uuidv7();
    const a = await park(t, "c1");
    const b = await park(t, "c1", { type: null }); // pre-migration row: no envelope, cannot replay
    const res = await call(staff, "POST", "/replay", {
      reason: "fixed bug 123",
      ids: [
        { tenantId: t, id: a.id },
        { tenantId: t, id: b.id },
      ],
    });
    expect(await res.json()).toEqual({ requested: 1, more: false });
    expect((await row(t, a.id))?.replay_requested_at).not.toBeNull();
    expect((await row(t, b.id))?.replay_requested_at).toBeNull();
    const [log] = await audits(t);
    expect(log).toMatchObject({
      action: "infra.dead_letter.replay_requested",
      reason: "fixed bug 123",
    });
    expect(log?.after).toMatchObject({ count: 1 });
    expect(JSON.stringify(log)).not.toContain("card-4242");
  });

  it("needs an Idempotency-Key; a repeat returns the same answer with one audit row", async () => {
    const t = uuidv7();
    const a = await park(t, "c1");
    const req = { reason: "poison", ids: [{ tenantId: t, id: a.id }] };
    expect((await call(staff, "POST", "/discard", req, null)).status).toBe(422);
    expect((await call(staff, "POST", "/discard", req, "short")).status).toBe(422);
    expect((await row(t, a.id))?.status).toBe("open");
    expect((await call(nobody, "POST", "/discard", req, null)).status).toBe(404);
    const key = `idem-${uuidv7()}`;
    const first = await call(staff, "POST", "/discard", req, key);
    const second = await call(staff, "POST", "/discard", req, key);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(await second.text());
    expect(second.headers.get("idempotency-replayed")).toBe("true");
    expect(
      (await audits(t)).filter((x) => x.action === "infra.dead_letter.discarded"),
    ).toHaveLength(1);
    const other = await call(staff, "POST", "/discard", { ...req, reason: "different" }, key);
    expect(other.status).toBe(422);
  });

  it("filtered replay and discard span tenants; body needs reason and exactly one selector", async () => {
    const t1 = uuidv7();
    const t2 = uuidv7();
    const x = await park(t1, "cx");
    const y = await park(t2, "cx");
    const keep = await park(t1, "other");
    expect(
      (await call(staff, "POST", "/discard", { ids: [{ tenantId: t1, id: x.id }] })).status,
    ).toBe(422);
    expect(
      (await call(staff, "POST", "/discard", { reason: "r", filter: {}, ids: [] })).status,
    ).toBe(422);
    expect((await call(staff, "POST", "/discard", { reason: "r" })).status).toBe(422);
    const res = await call(staff, "POST", "/discard", {
      reason: "poison",
      filter: { consumer: "cx" },
    });
    expect(await res.json()).toEqual({ discarded: 2, more: false });
    expect((await row(t1, x.id))?.status).toBe("discarded");
    expect((await row(t2, y.id))?.status).toBe("discarded");
    expect((await row(t1, keep.id))?.status).toBe("open");
    expect((await audits(t2)).at(-1)?.action).toBe("infra.dead_letter.discarded");
    // a discarded row cannot be requested again
    const again = await call(staff, "POST", "/replay", {
      reason: "r",
      ids: [{ tenantId: t1, id: x.id }],
    });
    expect(await again.json()).toEqual({ requested: 0, more: false });
  });

  it("replay runs ONLY the named consumer, once, and a repeat does not re-run it", async () => {
    const t = uuidv7();
    const named = vi.fn();
    const sibling = vi.fn();
    const consumers = [
      defineConsumer({
        name: "named",
        events: ["test.thing.happened@v1"],
        maxAttempts: 1,
        handle: named,
      }),
      defineConsumer({
        name: "sibling",
        events: ["test.thing.happened@v1"],
        maxAttempts: 1,
        handle: sibling,
      }),
    ];
    const dl = await park(t, "named");
    await call(staff, "POST", "/replay", { reason: "retry", ids: [{ tenantId: t, id: dl.id }] });
    const deps = { pool: worker, consumers, logger };
    expect(await runDeadLetterReplays(deps)).toBeGreaterThanOrEqual(1);
    expect(named).toHaveBeenCalledTimes(1);
    expect(sibling).not.toHaveBeenCalled();
    expect(named.mock.calls[0]?.[0]).toMatchObject({
      id: dl.eventId,
      tenantId: t,
      type: "test.thing.happened",
    });
    expect((await row(t, dl.id))?.status).toBe("replayed");
    // second request for the same (already replayed) row is a no-op; handler is not re-run
    await runDeadLetterReplays(deps);
    expect(named).toHaveBeenCalledTimes(1);
  });

  it("a successful replay writes its audit row in the same tx, without payload", async () => {
    const t = uuidv7();
    const consumers = [
      defineConsumer({
        name: "aud",
        events: ["test.thing.happened@v1"],
        maxAttempts: 1,
        handle: () => Promise.resolve(),
      }),
    ];
    const dl = await park(t, "aud");
    await call(staff, "POST", "/replay", { reason: "retry", ids: [{ tenantId: t, id: dl.id }] });
    await runDeadLetterReplays({ pool: worker, consumers, logger });
    const log = (await audits(t)).find((a) => a.action === "infra.dead_letter.replayed");
    expect(log).toBeDefined();
    expect(JSON.stringify(log)).not.toContain("card-4242");
    expect((await row(t, dl.id))?.status).toBe("replayed");
  });

  it("a row discarded after the replay select is skipped: no handler, no dead letter, no processed row", async () => {
    const t = uuidv7();
    const handle = vi.fn();
    const consumers = [
      defineConsumer({ name: "race", events: ["test.thing.happened@v1"], maxAttempts: 3, handle }),
    ];
    const dl = await park(t, "race");
    await call(staff, "POST", "/replay", { reason: "retry", ids: [{ tenantId: t, id: dl.id }] });
    const racing = Object.assign(Object.create(worker) as pg.Pool, {
      query: async (...args: unknown[]) => {
        const res = await (worker.query as (...a: unknown[]) => Promise<unknown>)(...args);
        if (String(args[0]).includes("order by replay_requested_at"))
          await admin.query(
            "update infra.dead_letters set status='discarded', discard_reason='no', resolved_at=now() where id=$1",
            [dl.id],
          );
        return res;
      },
    });
    await runDeadLetterReplays({
      pool: racing,
      consumers,
      logger,
      backoff: { sleep: () => Promise.resolve() },
    });
    expect(handle).not.toHaveBeenCalled();
    expect(await row(t, dl.id)).toMatchObject({ status: "discarded", error: "boom" });
    const p = await admin.query("select 1 from infra.processed_events where tenant_id = $1", [t]);
    expect(p.rowCount).toBe(0);
  });

  it("a replay that fails again stays open with the new error and no pending request", async () => {
    const t = uuidv7();
    const consumers = [
      defineConsumer({
        name: "flaky",
        events: ["test.thing.happened@v1"],
        maxAttempts: 1,
        handle: () => Promise.reject(new Error("still broken")),
      }),
    ];
    const dl = await park(t, "flaky");
    await call(staff, "POST", "/replay", { reason: "try", ids: [{ tenantId: t, id: dl.id }] });
    await runDeadLetterReplays({ pool: worker, consumers, logger });
    expect(await row(t, dl.id)).toMatchObject({
      status: "open",
      replay_requested_at: null,
      error: "still broken",
    });
  });

  it("a request for a consumer this worker does not run is dropped, row stays open", async () => {
    const t = uuidv7();
    const dl = await park(t, "gone");
    await call(staff, "POST", "/replay", { reason: "try", ids: [{ tenantId: t, id: dl.id }] });
    await runDeadLetterReplays({ pool: worker, consumers: [], logger });
    expect(await row(t, dl.id)).toMatchObject({ status: "open", replay_requested_at: null });
  });
});

describe("platform database role", () => {
  it("wb_app cannot read or triage dead letters, with or without the flag and a tenant", async () => {
    const t = uuidv7();
    await park(t, "c1");
    for (const tenantId of ["", t]) {
      for (const sql of [
        "select 1 from infra.dead_letters",
        "update infra.dead_letters set status = 'replayed'",
        "delete from infra.dead_letters",
      ]) {
        const c = await app.connect();
        try {
          await c.query("begin");
          await c.query(
            "select set_config('app.platform', 'on', true), set_config('app.tenant_id', $1, true)",
            [tenantId],
          );
          await expect(c.query(sql), sql).rejects.toThrow(/permission denied/);
        } finally {
          await c.query("rollback");
          c.release();
        }
      }
    }
  });

  it("keeps wb_app out even if a grant returns: the restrictive policy returns no rows", async () => {
    const t = uuidv7();
    await park(t, "c1");
    const c = await admin.connect();
    // As wb_app, with the row's tenant set, so only no_app_access can hide it.
    const visible = async () => {
      await c.query("set local role wb_app");
      await c.query("select set_config('app.tenant_id', $1, true)", [t]);
      const r = await c.query("select 1 from infra.dead_letters");
      await c.query("reset role");
      return r.rowCount;
    };
    try {
      await c.query("begin");
      await c.query("grant select on infra.dead_letters to wb_app");
      expect(await visible()).toBe(0);
      // Control: without the policy the same grant would show the row.
      await c.query("drop policy no_app_access on infra.dead_letters");
      expect(await visible()).toBe(1);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("wb_platform reaches no tenant's idempotency rows", async () => {
    const t = uuidv7();
    await admin.query(
      `insert into infra.idempotency_keys (tenant_id, key, request_hash, status, response_status, response_body, response_headers, expires_at)
       values ($1, 'tenant-key-1', 'h', 'completed', 200, '{}', '{}', now() + interval '1 hour')`,
      [t],
    );
    const c = await platform.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [t]);
      expect((await c.query("select 1 from infra.idempotency_keys")).rowCount).toBe(0);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("wb_platform sees dead letters only with the platform flag, and no platform policy applies elsewhere", async () => {
    await park(uuidv7(), "c2");
    expect((await platform.query("select 1 from infra.dead_letters")).rowCount).toBe(0);
    expect(await findPlatformPolicyRoleLeaks(admin)).toEqual([]);
  });
});
