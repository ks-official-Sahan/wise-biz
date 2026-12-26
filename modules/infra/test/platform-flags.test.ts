import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { createPool, migrate, platformWritesEnabled } from "@wise-biz/db";
import { toProblem } from "@wise-biz/errors";
import { defineConsumer } from "@wise-biz/events";
import { uuidv7 } from "@wise-biz/ids";
import { createAuditChainer } from "@wise-biz/module-audit";
import { PLATFORM_ADMIN_ROLE } from "@wise-biz/policy";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createInfraModule, runDeadLetterReplays } from "../src/index.ts";

import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const root = join(import.meta.dirname, "..", "..");
const AUDIT_SCOPE = "00000000-0000-7000-8000-000000000000";
let db: Awaited<ReturnType<typeof testDatabase>>;
let admin: pg.Pool;
let worker: pg.Pool;
let platform: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: join(root, "infra", "migrations") },
    { module: "audit", dir: join(root, "audit", "migrations") },
  ]);
  admin = createPool(db.url("admin"));
  worker = createPool(db.url("worker"));
  platform = createPool(db.url("platform"));
}, 120_000);

afterAll(async () => {
  await Promise.all([admin.end(), worker.end(), platform.end()]);
  await db.drop();
});

beforeEach(async () => {
  await admin.query("update infra.platform_flags set enabled = true");
  await admin.query("delete from infra.dead_letters");
});

// A getter: the pool only exists after beforeAll.
const mod = createInfraModule({
  get platformPool() {
    return platform;
  },
});
function appFor(roles: string[]) {
  const userId = uuidv7();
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
    get pool(): pg.Pool {
      throw new Error("the flag routes must not use the wb_app pool");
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
const PATH = "/v1/platform/flags/platform-writes";
const flip = (body: unknown, key: string | null = uuidv7(), a = staff) =>
  a.request(PATH, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key === null ? {} : { "idempotency-key": key }),
    },
    body: JSON.stringify(body),
  });
const off = (reason = "incident") => flip({ enabled: false, reason });
const on = () => flip({ enabled: true, reason: "resolved" });
const enabled = async () =>
  (await admin.query<{ enabled: boolean }>("select enabled from infra.platform_flags")).rows[0]
    ?.enabled;
const flagAudits = async () =>
  (
    await admin.query<{ before: unknown; after: unknown; reason: string }>(
      `select before, after, reason from audit.audit_log
        where tenant_id = $1 and action = 'infra.platform_flag.set' order by at`,
      [AUDIT_SCOPE],
    )
  ).rows;

async function park(tenantId: string, consumer = "c1", requested = true) {
  const [id, eventId] = [uuidv7(), uuidv7()];
  await admin.query(
    `insert into infra.dead_letters (tenant_id, id, consumer, event_id, error, attempts, payload,
       topic, key, type, version, headers, event_created_at, replay_requested_at, replay_requested_by, replay_reason)
     values ($1,$2,$3,$4,'boom',3,'{}','t','k','test.thing.happened',1,'{}', now(),
       case when $5 then now() end, $6, 'retry')`,
    [tenantId, id, consumer, eventId, requested, uuidv7()],
  );
  return id;
}
const pending = async () =>
  (
    await admin.query(
      "select 1 from infra.dead_letters where status = 'open' and replay_requested_at is not null",
    )
  ).rowCount;
const actions = async (t: string) =>
  (
    await admin.query<{ action: string }>(
      "select action from audit.audit_log where tenant_id = $1 order by at",
      [t],
    )
  ).rows.map((r) => r.action);

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const consumerOf = (handle: () => Promise<void>) => [
  defineConsumer({ name: "c1", events: ["test.thing.happened@v1"], maxAttempts: 1, handle }),
];
const run = (handle: () => Promise<void>) =>
  runDeadLetterReplays({ pool: worker, consumers: consumerOf(handle), logger });

function signal() {
  let fire: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { done, fire };
}

/** The statements of the sessions blocked on a lock in this database. */
const blocked = async () =>
  (
    await admin.query<{ query: string }>(
      "select query from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
    )
  ).rows.map((r) => r.query);
const FLAG_LOCK = /from infra\.platform_flags .*for update/;

/** True once some session is blocked on a lock. */
const someoneWaits = async () =>
  (
    await admin.query(
      "select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
    )
  ).rowCount !== 0;

describe("the flag row", () => {
  it.each(["app", "worker", "store_mcp", "platform_mcp"] as const)(
    "wb_%s cannot read or change it directly",
    async (role) => {
      const pool = createPool(db.url(role));
      try {
        for (const sql of [
          "select enabled from infra.platform_flags",
          "update infra.platform_flags set enabled = false",
          "select * from infra.platform_flags for share",
          "insert into infra.platform_flags (key, enabled) values ('x', true)",
          "delete from infra.platform_flags",
        ])
          await expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
      } finally {
        await pool.end();
      }
      expect(await enabled()).toBe(true);
    },
  );

  it("only wb_platform and wb_worker may call the check", async () => {
    const r = await admin.query<{ role: string; ok: boolean }>(
      `select role, has_function_privilege(role, 'infra.platform_writes_enabled()', 'EXECUTE') as ok
         from unnest(array['wb_app','wb_worker','wb_platform','wb_store_mcp','wb_platform_mcp','wb_chainer']) as role`,
    );
    expect(r.rows.filter((x) => x.ok).map((x) => x.role)).toEqual(["wb_worker", "wb_platform"]);
    expect(await platformWritesEnabled(worker)).toBe(true);
    await off();
    expect(await platformWritesEnabled(worker)).toBe(false);
  });

  it("wb_platform cannot insert or delete it", async () => {
    for (const sql of [
      "insert into infra.platform_flags (key, enabled) values ('x', true)",
      "delete from infra.platform_flags",
    ])
      await expect(platform.query(sql), sql).rejects.toThrow(/permission denied/);
  });
});

describe("flag route", () => {
  it("is 404 for anyone who is not a platform admin, before any parsing", async () => {
    const outsider = appFor(["owner"]);
    expect((await outsider.request(PATH)).status).toBe(404);
    expect((await flip({ junk: 1 }, null, outsider)).status).toBe(404);
    expect(await enabled()).toBe(true);
  });

  it("needs a key and a reason", async () => {
    expect((await flip({ enabled: false, reason: "r" }, null)).status).toBe(422);
    expect((await flip({ enabled: false })).status).toBe(422);
    expect((await flip({ enabled: false, reason: "  " })).status).toBe(422);
    expect(await enabled()).toBe(true);
  });

  it("reads and flips, on again while off, with an audit row each time", async () => {
    const before = (await flagAudits()).length;
    expect(await (await off()).json()).toEqual({ enabled: false, cancelledReplays: 0 });
    expect(await (await staff.request(PATH)).json()).toMatchObject({ enabled: false });
    expect((await on()).status).toBe(200);
    expect(await enabled()).toBe(true);
    const log = (await flagAudits()).slice(before);
    expect(log).toMatchObject([
      {
        before: { enabled: true },
        after: { enabled: false },
        reason: "incident",
      },
      {
        before: { enabled: false },
        after: { enabled: true },
        reason: "resolved",
      },
    ]);
  });

  it("leaves audit rows that the chainer seals", async () => {
    await off();
    const pool = createPool(db.url("chainer"));
    try {
      await createAuditChainer({ pool, logger }).tick();
    } finally {
      await pool.end();
    }
    const r = await admin.query(
      "select 1 from audit.audit_log where hash is null and tenant_id = $1",
      [AUDIT_SCOPE],
    );
    expect(r.rowCount).toBe(0);
    expect((await flagAudits()).length).toBeGreaterThan(0);
  });

  it("replays by key without flipping again", async () => {
    const key = uuidv7();
    const body = { enabled: false, reason: "r" };
    const first = await (await flip(body, key)).text();
    await on();
    const again = await flip(body, key);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(await again.text()).toBe(first);
    expect(await enabled()).toBe(true);
    expect((await flip({ ...body, enabled: true }, key)).status).toBe(422);
  });

  it("writes nothing when the audit row fails", async () => {
    await admin.query(`create or replace function public.boom() returns trigger language plpgsql as
      $$ begin raise exception 'boom'; end $$`);
    await admin.query(
      "create trigger boom before insert on audit.audit_log for each row execute function public.boom()",
    );
    try {
      expect((await off()).status).toBe(500);
    } finally {
      await admin.query("drop trigger boom on audit.audit_log");
    }
    expect(await enabled()).toBe(true);
  });

  it("waits for an in-flight write, and the next one sees the new value", async () => {
    const writer = await platform.connect();
    try {
      await writer.query("begin");
      expect(await platformWritesEnabled(writer)).toBe(true);
      let flipped = false;
      const res = Promise.resolve(off()).then((r) => {
        flipped = true;
        return r;
      });
      await vi.waitFor(async () => {
        expect(await someoneWaits()).toBe(true);
      });
      expect(flipped).toBe(false);
      await writer.query("commit");
      expect((await res).status).toBe(200);
      await writer.query("begin");
      expect(await platformWritesEnabled(writer)).toBe(false);
      await writer.query("commit");
    } finally {
      writer.release();
    }
  });
});

describe("queued dead-letter replays", () => {
  it("are cancelled by switching off, audited per tenant, and stay cancelled", async () => {
    const t = uuidv7();
    await park(t);
    await park(t);
    expect(await (await off()).json()).toEqual({ enabled: false, cancelledReplays: 2 });
    expect(await pending()).toBe(0);
    expect(await actions(t)).toEqual(["infra.dead_letter.replay_cancelled"]);
    await on();
    const handle = vi.fn(() => Promise.resolve());
    expect(await run(handle)).toBe(0);
    expect(handle).not.toHaveBeenCalled();
  });

  it("requested while off are cancelled by switching on", async () => {
    await off();
    await park(uuidv7());
    expect(await (await on()).json()).toEqual({ enabled: true, cancelledReplays: 1 });
    expect(await pending()).toBe(0);
  });

  it("switching on when already on keeps the queue", async () => {
    await park(uuidv7());
    await on();
    expect(await pending()).toBe(1);
  });

  it("are not sent by the worker while off, and are cancelled", async () => {
    const t = uuidv7();
    await off();
    await park(t);
    const handle = vi.fn(() => Promise.resolve());
    expect(await run(handle)).toBe(0);
    expect(handle).not.toHaveBeenCalled();
    expect(await pending()).toBe(0);
    expect(await actions(t)).toEqual(["infra.dead_letter.replay_cancelled"]);
    const p = await admin.query("select 1 from infra.processed_events where tenant_id = $1", [t]);
    expect(p.rowCount).toBe(0);
  });

  it("a flip waits for a replay that is being sent", async () => {
    await park(uuidv7());
    const started = signal();
    const gate = signal();
    const sending = run(async () => {
      started.fire();
      await gate.done;
    });
    await started.done;
    const res = off();
    // The flip must stop at the flag row, not later at the dead letter the worker also holds.
    await vi.waitFor(async () => {
      expect(await blocked()).not.toEqual([]);
    });
    expect(await blocked()).toEqual([expect.stringMatching(FLAG_LOCK)]);
    gate.fire();
    expect(await sending).toBe(1);
    expect(await (await res).json()).toEqual({ enabled: false, cancelledReplays: 0 });
  });
});

describe("replay and discard batches", () => {
  const batch = (kind: "replay" | "discard", ids: object[], key: string = uuidv7()) =>
    staff.request(`/v1/platform/dead-letters/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ reason: "r", ids }),
    });
  const snapshot = async () => ({
    rows: (await admin.query("select * from infra.dead_letters order by id")).rows,
    audit: (await admin.query("select count(*)::int as n from audit.audit_log")).rows,
    keys: (await admin.query("select count(*)::int as n from infra.idempotency_keys")).rows,
  });

  it.each(["replay", "discard"] as const)(
    "%s is refused while off, with nothing written",
    async (kind) => {
      const t = uuidv7();
      const id = await park(t, "c1", false);
      await off();
      const before = await snapshot();
      const res = await batch(kind, [{ tenantId: t, id }]);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "CONFLICT" });
      expect(await snapshot()).toEqual(before);
    },
  );

  it("a completed batch still replays its stored result while off", async () => {
    const t = uuidv7();
    const ids = [{ tenantId: t, id: await park(t, "c1", false) }];
    const key = uuidv7();
    const first = await (await batch("replay", ids, key)).text();
    await off();
    const again = await batch("replay", ids, key);
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(await again.text()).toBe(first);
  });

  it("a request in flight during a flip leaves no queued replay", async () => {
    const t = uuidv7();
    const id = await park(t, "c1", false);
    const holder = await admin.connect();
    try {
      // Stops the request between its dead-letter update and its commit.
      await holder.query("begin");
      await holder.query("lock table audit.audit_log in share mode");
      const request = Promise.resolve(batch("replay", [{ tenantId: t, id }]));
      await vi.waitFor(async () => {
        expect(await blocked()).toHaveLength(1);
      });
      const flipped = off();
      await vi.waitFor(async () => {
        expect(await blocked()).toHaveLength(2);
      });
      await holder.query("commit");
      expect((await request).status).toBe(200);
      expect((await flipped).status).toBe(200);
      expect(await pending()).toBe(0);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });
});
