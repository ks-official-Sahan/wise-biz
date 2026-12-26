import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";

import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  changedRows,
  createPool,
  findTablesWithoutRls,
  migrate,
  pruneSnapshots,
  readSnapshot,
  withTenantTx,
  writeSnapshot,
} from "../src/index.ts";

import { auditDir } from "./audit-helpers.ts";
import { uuid7 } from "./helpers.ts";
import { ctx, infraDir } from "./infra-helpers.ts";

import type { CapturedRow, RestorableKind } from "../src/index.ts";
import type pg from "pg";

const KIND = "billing.trial.extend";
const roles = [
  "app",
  "worker",
  "chainer",
  "mcp",
  "store_mcp",
  "platform_mcp",
  "platform",
  "admin",
] as const;
let pools: Record<(typeof roles)[number], pg.Pool>;
let drop: () => Promise<void>;

beforeAll(async () => {
  const db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: infraDir },
    { module: "audit", dir: auditDir },
  ]);
  pools = Object.fromEntries(roles.map((r) => [r, createPool(db.url(r))])) as typeof pools;
  drop = () => db.drop();
});
afterAll(async () => {
  await Promise.all(Object.values(pools).map((p) => p.end()));
  await drop();
});

const row = (key: string, v: string): CapturedRow => ({ key, values: { v } });

async function write(
  tenant: string,
  opts: { before?: CapturedRow[]; after?: CapturedRow[]; kind?: RestorableKind } = {},
) {
  const id = uuid7();
  await withTenantTx(pools.platform, ctx(tenant), (tx) =>
    writeSnapshot(tx, {
      id,
      kind: opts.kind ?? KIND,
      before: opts.before ?? [row("a", "old")],
      after: opts.after ?? [row("a", "new")],
      audit: {
        actorType: "user",
        actorId: "staff",
        action: "test.write",
        entity: "test",
        after: { x: 1 },
        requestId: "r",
      },
    }),
  );
  return id;
}
const read = (tenant: string, id: string) =>
  withTenantTx(pools.platform, ctx(tenant), (tx) => readSnapshot(tx, id));
const count = async (table: string, tenant: string) =>
  Number(
    (
      await pools.admin.query<{ n: string }>(
        `select count(*) n from ${table} where tenant_id = $1`,
        [tenant],
      )
    ).rows[0]?.n,
  );
const state = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "ok";
};

describe("snapshot engine", () => {
  it("round-trips before-images, with absent markers, and links the audit row", async () => {
    const t = uuid7();
    const id = await write(t, {
      before: [row("kept", "1"), row("deleted", "2")],
      after: [row("kept", "3"), row("inserted", "4")],
    });
    const snap = await read(t, id);
    expect(snap?.rows.map((r) => [r.key, r.before])).toEqual([
      ["kept", { v: "1" }],
      ["deleted", { v: "2" }],
      ["inserted", null],
    ]);
    if (!snap) throw new Error("no snapshot");
    expect(changedRows(snap, [row("kept", "3"), row("inserted", "4")])).toEqual([]);
    expect(changedRows(snap, [row("kept", "9"), row("deleted", "2")])).toEqual([
      { key: "kept", fields: ["v"] },
      { key: "deleted", fields: ["v"] },
      { key: "inserted", fields: ["v"] },
    ]);
    const audit = await pools.admin.query<{ after: { snapshotId: string } }>(
      "select after from audit.audit_log where tenant_id = $1",
      [t],
    );
    expect(audit.rows[0]?.after.snapshotId).toBe(id);
  });

  it("is invisible to another tenant", async () => {
    const id = await write(uuid7());
    expect(await read(uuid7(), id)).toBeNull();
  });

  it("refuses an unlisted kind on write and on read", async () => {
    const t = uuid7();
    await expect(write(t, { kind: "audit.log" as RestorableKind })).rejects.toThrow(/restorable/);
    expect(await count("audit.audit_log", t)).toBe(0);
    const id = await write(t);
    await asReplica("update audit.snapshots set kind = 'audit.log' where id = $1", [id]);
    expect(await read(t, id)).toBeNull();
  });

  /** Superuser with triggers off: stands in for tampering no runtime role can do. */
  async function asReplica(sql: string, params: unknown[]) {
    const c = await pools.admin.connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query(sql, params);
      await c.query("set session_replication_role = origin");
    } finally {
      c.release();
    }
  }

  it("refuses a tampered link or payload", async () => {
    const t = uuid7();
    const byLink = await write(t);
    await asReplica("update audit.snapshots set audit_public_id = $2 where id = $1", [
      byLink,
      uuid7(),
    ]);
    expect(await read(t, byLink)).toBeNull();

    const byPayload = await write(t);
    const other = await write(t, { before: [row("a", "forged")] });
    await asReplica(
      "update audit.snapshots set payload = (select payload from audit.snapshots where id = $2) where id = $1",
      [byPayload, other],
    );
    expect(await read(t, byPayload)).toBeNull();

    // Forged by the platform role itself: no audit row vouches for it.
    const forged = uuid7();
    await withTenantTx(pools.platform, ctx(t), (tx) =>
      tx.query(
        `insert into audit.snapshots (tenant_id, id, kind, actor_id, request_id, audit_public_id, payload)
         select tenant_id, $1, kind, actor_id, request_id, audit_public_id, payload from audit.snapshots where id = $2`,
        [forged, other],
      ),
    );
    expect(await read(t, forged)).toBeNull();
    expect(await read(t, other)).not.toBeNull();
  });

  it("names only the fields that differ", async () => {
    const t = uuid7();
    const after = [{ key: "a", values: { same: "1", other: "2" } }];
    const snap = await read(t, await write(t, { after }));
    if (!snap) throw new Error("no snapshot");
    expect(changedRows(snap, [{ key: "a", values: { same: "1", other: "3" } }])).toEqual([
      { key: "a", fields: ["other"] },
    ]);
  });

  /** A stored payload replaced by another, with the audit row's hash updated to match: the link stays valid. */
  async function forge(id: string, json: string) {
    const payload = gzipSync(json);
    await asReplica("update audit.snapshots set payload = $2 where id = $1", [id, payload]);
    await asReplica(
      `update audit.audit_log set after = jsonb_set(after, '{snapshotHash}', to_jsonb(encode(sha256($2), 'hex')))
        where public_id = $1`,
      [id, payload],
    );
  }
  const good = { key: "a", before: { v: "1" }, afterHash: "absent" };
  const body = (rows: unknown) => JSON.stringify({ kind: KIND, rows });

  it("accepts a well-formed forged payload, so the refusals below are about shape and size", async () => {
    const t = uuid7();
    const id = await write(t);
    await forge(id, body([good]));
    expect(await read(t, id)).not.toBeNull();
  });

  it.each([
    ["not JSON", "{"],
    ["not an object", "null"],
    ["no rows", JSON.stringify({ kind: KIND })],
    ["empty rows", body([])],
    ["a row that is not an object", body([1])],
    ["an empty key", body([{ ...good, key: "" }])],
    ["no before-image", body([{ key: "a", afterHash: "absent" }])],
    ["a nested value", body([{ ...good, before: { v: {} } }])],
    ["no after hash", body([{ key: "a", before: null }])],
    ["a row-level hash", body([{ ...good, afterHash: "abc" }])],
    // Valid JSON of a valid shape, past the uncompressed cap.
    ["over the read bound", body([good]) + " ".repeat(1_100_000)],
  ])("refuses a linked payload with %s", async (_name, json) => {
    const t = uuid7();
    const id = await write(t);
    await forge(id, json);
    expect(await read(t, id)).toBeNull();
  });

  it("fails the whole write on an oversized payload", async () => {
    const t = uuid7();
    // Incompressible: the compressed cap; then highly compressible: the uncompressed cap.
    for (const big of [randomBytes(400_000).toString("base64"), "a".repeat(1_100_000)]) {
      await expect(write(t, { before: [row("a", big)] })).rejects.toThrow(/too large/);
    }
    expect(await count("audit.audit_log", t)).toBe(0);
    expect(await count("audit.snapshots", t)).toBe(0);
  });
});

describe("audit.snapshots privileges", () => {
  it("passes rls-check", async () => {
    expect(await findTablesWithoutRls(pools.admin, ["audit"])).toEqual([]);
  });

  it("gives app, chainer, mcp, store_mcp and platform_mcp nothing", async () => {
    const t = uuid7();
    await write(t);
    for (const role of ["app", "chainer", "mcp", "store_mcp", "platform_mcp"] as const) {
      for (const sql of [
        "select 1 from audit.snapshots",
        "insert into audit.snapshots (tenant_id) values (gen_random_uuid())",
        "update audit.snapshots set kind = 'x'",
        "delete from audit.snapshots",
        "select audit.snapshot_linked(gen_random_uuid())",
      ])
        expect(await state(pools[role].query(sql)), `${role}: ${sql}`).toBe("42501");
    }
  });

  it("nobody updates one; platform cannot delete or set created_at", async () => {
    for (const role of ["platform", "worker", "admin"] as const)
      expect(await state(pools[role].query("update audit.snapshots set kind = 'x'")), role).toBe(
        "42501",
      );
    for (const sql of [
      "delete from audit.snapshots",
      "insert into audit.snapshots (tenant_id, created_at) values (gen_random_uuid(), now())",
      "select 1 from audit.audit_log",
    ])
      expect(await state(pools.platform.query(sql)), sql).toBe("42501");
    expect(await state(pools.worker.query("select payload from audit.snapshots"))).toBe("42501");
  });

  // Why the writer chooses public_id and uses now(): the generated key cannot be read back.
  it("platform can insert an audit row but not return its id or at", async () => {
    const t = uuid7();
    const insert = (suffix: string) =>
      state(
        withTenantTx(pools.platform, ctx(t), (tx) =>
          tx.query(
            `insert into audit.audit_log (tenant_id, actor_type, actor_id, action, entity, request_id)
             values ($1, 'user', 'u', 'a', 'e', 'r')${suffix}`,
            [t],
          ),
        ),
      );
    expect(await insert("")).toBe("ok");
    expect(await insert(" returning id, at")).toBe("42501");
  });

  it("the worker deletes a 91-day-old row and never an 89-day-old one", async () => {
    const t = uuid7();
    const young = await write(t);
    const old = await write(t);
    for (const [id, days] of [
      [young, 89],
      [old, 91],
    ] as const) {
      const c = await pools.admin.connect();
      try {
        await c.query("set session_replication_role = replica");
        await c.query(
          "update audit.snapshots set created_at = now() - make_interval(days => $2) where id = $1",
          [id, days],
        );
        await c.query("set session_replication_role = origin");
      } finally {
        c.release();
      }
    }
    // Naming the tenant must not widen what the worker may delete.
    await withTenantTx(pools.worker, ctx(t), (tx) =>
      tx.query("delete from audit.snapshots where created_at < now()"),
    );
    await pruneSnapshots(pools.worker);
    const left = await pools.admin.query<{ id: string }>(
      "select id from audit.snapshots where tenant_id = $1",
      [t],
    );
    expect(left.rows.map((r) => r.id)).toEqual([young]);
  });
});

describe("query plans", () => {
  it("read, link check and prune use their indexes", async () => {
    const t = uuid7();
    const id = await write(t);
    const c = await pools.admin.connect();
    const plan = async (sql: string, params: unknown[] = []) => {
      const r = await c.query<{ "QUERY PLAN": string }>(`explain ${sql}`, params);
      return r.rows.map((x) => x["QUERY PLAN"]).join("\n");
    };
    try {
      await c.query("begin");
      await c.query("set local enable_seqscan = off");
      expect(
        await plan("select kind, payload from audit.snapshots where tenant_id = $1 and id = $2", [
          t,
          id,
        ]),
      ).toContain("snapshots_pkey");
      const link = await plan(
        `select 1 from audit.snapshots s join audit.audit_log a
           on a.tenant_id = s.tenant_id and a.at = s.audit_at and a.public_id = s.audit_public_id
          where s.tenant_id = $1 and s.id = $2`,
        [t, id],
      );
      expect(link).toContain("snapshots_pkey");
      // Partition indexes are named after the partition: <partition>_pkey.
      expect(link).toMatch(/audit_log_y\d{4}m\d\d_pkey/);
      expect(
        await plan("delete from audit.snapshots where created_at < now() - interval '90 days'"),
      ).toContain("snapshots_created_idx");
      await c.query("rollback");
    } finally {
      c.release();
    }
  });
});
