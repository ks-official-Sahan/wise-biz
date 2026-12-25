import { createHash } from "node:crypto";

import {
  appendAudit,
  lockIdempotencyKey,
  platformWritesEnabled,
  saveIdempotencyResponse,
} from "@wise-biz/db";
import { withPlatformTx } from "@wise-biz/db/platform";
import { DomainError } from "@wise-biz/errors";
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  IDEMPOTENCY_HEADER,
  REPLAYED_HEADER,
  requestHash,
  requireUser,
} from "@wise-biz/module-kit";
import { PLATFORM_ADMIN_ROLE } from "@wise-biz/policy";
import { z } from "zod";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { TxHandle } from "@wise-biz/db";
import type { AppEnv } from "@wise-biz/module-kit";
import type { Context, MiddlewareHandler } from "hono";
import type pg from "pg";

const BASE = "/v1/platform/dead-letters";
/** Rows one filtered replay/discard may touch. A bigger match answers `more: true` and staff repeat. */
export const MAX_BATCH = 200;

// Defence in depth: apps/api's platformGuard covers /v1/platform/*, but a module must not rely on mount order.
// Runs BEFORE any parsing, so a non-staff caller learns nothing from a 404 vs 422 difference.
export const staffOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const auth = c.get("auth");
  if (auth.kind !== "user" || !auth.roles.includes(PLATFORM_ADMIN_ROLE))
    throw new DomainError("NOT_FOUND", "Not found");
  await next();
};

/** Idempotency rows are tenant-keyed; staff batches span tenants, so they live under this fixed scope, per actor. */
export const PLATFORM_SCOPE = "00000000-0000-0000-0000-000000000000";
const KEY_RE = /^[A-Za-z0-9_-]{8,255}$/;

const uuid = z.uuid();
const Filter = z.strictObject({
  tenantId: uuid.optional(),
  consumer: z.string().min(1).max(100).optional(),
  type: z.string().min(1).max(200).optional(),
  status: z.enum(["open", "replayed", "discarded"]).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
});
const ListQuery = Filter.extend({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: z.string().max(200).optional(),
});
const Ref = z.strictObject({ tenantId: uuid, id: uuid });
const Reason = z.string().trim().min(1).max(500);
/** Exactly one of an explicit id list or a filter. A filter acts on open rows only. */
const BatchBody = z.strictObject({
  reason: Reason,
  ids: z.array(Ref).min(1).max(MAX_BATCH).optional(),
  filter: Filter.omit({ status: true }).optional(),
});

function invalid(issues: readonly z.core.$ZodIssue[], what: string): never {
  throw new DomainError("VALIDATION_FAILED", `invalid ${what}`, {
    fieldErrors: issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });
}

/** Keyset cursor over (failed_at, id): the timestamp travels as the exact microsecond text Postgres produced. */
const CURSOR_RE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|([0-9a-f-]{36})$/;
const encodeCursor = (at: string, id: string) => Buffer.from(`${at}|${id}`).toString("base64url");
function decodeCursor(cursor: string): { at: string; id: string } {
  const m = CURSOR_RE.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  const at = m?.[1];
  const id = m?.[2];
  if (at === undefined || id === undefined || !uuid.safeParse(id).success)
    invalid(
      [{ code: "custom", path: ["after"], message: "invalid cursor", input: cursor }],
      "query",
    );
  return { at, id };
}

interface ListRow {
  tenant_id: string;
  id: string;
  consumer: string;
  event_id: string;
  type: string | null;
  version: number | null;
  error: string;
  attempts: number;
  failed_at: Date;
  failed_key: string;
  status: string;
  replay_requested_at: Date | null;
  resolved_at: Date | null;
  discard_reason: string | null;
}
// Explicit columns: the payload only ever leaves through the detail route.
const LIST_COLS = `tenant_id, id, consumer, event_id, type, version, error, attempts, failed_at,
  to_char(failed_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as failed_key,
  status, replay_requested_at, resolved_at, discard_reason`;

const iso = (d: Date | null) => (d === null ? null : d.toISOString());
const view = (r: ListRow) => ({
  tenantId: r.tenant_id,
  id: r.id,
  consumer: r.consumer,
  eventId: r.event_id,
  type: r.type,
  version: r.version,
  error: r.error,
  attempts: r.attempts,
  failedAt: r.failed_at.toISOString(),
  status: r.status,
  replayRequestedAt: iso(r.replay_requested_at),
  resolvedAt: iso(r.resolved_at),
  discardReason: r.discard_reason,
});

type FilterInput = z.infer<typeof Filter>;
/** Builds `where` conditions with positional params starting at `params.length + 1`. Column names are literals. */
function conditions(f: FilterInput, params: unknown[]): string[] {
  const out: string[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    out.push(sql.replace("?", `$${String(params.length)}`));
  };
  if (f.tenantId !== undefined) add("tenant_id = ?", f.tenantId);
  if (f.consumer !== undefined) add("consumer = ?", f.consumer);
  if (f.type !== undefined) add("type = ?", f.type);
  if (f.status !== undefined) add("status = ?", f.status);
  if (f.from !== undefined) add("failed_at >= ?", f.from);
  if (f.to !== undefined) add("failed_at < ?", f.to);
  return out;
}

/**
 * Audit rows are tenant rows under RLS, and the platform policy only matches while no tenant is set. So: do the
 * dead-letter write first, then switch scope per tenant and append one audit row each (actor, reason, count; never
 * the payload). All in the caller's one transaction.
 */
export async function auditPerTenant(
  tx: TxHandle,
  rows: readonly { tenant_id: string }[],
  base: { action: string; actorId: string; reason: string; requestId: string; filter?: unknown },
): Promise<void> {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.tenant_id, (counts.get(r.tenant_id) ?? 0) + 1);
  for (const [tenantId, count] of counts) {
    await tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    await appendAudit(tx, [
      {
        actorType: "user",
        actorId: base.actorId,
        action: base.action,
        entity: "infra.dead_letter",
        after: { count, ...(base.filter === undefined ? {} : { filter: base.filter }) },
        reason: base.reason,
        requestId: base.requestId,
      },
    ]);
  }
}

/** Platform staff dead-letter triage: list, detail, replay request, discard. */
export function mountDeadLetterRoutes(
  app: OpenAPIHono<AppEnv>,
  opts: {
    /** wb_platform pool: the only role the platform-mode policies apply to (ADR 0051). */
    readonly platformPool?: pg.Pool | undefined;
  },
): void {
  app.use(`${BASE}/*`, staffOnly);
  app.use(BASE, staffOnly);
  const actor = (c: Context<AppEnv>) => requireUser(c).userId;
  // Fails closed: these transactions never fall back to the wb_app pool.
  const platformPool = () => {
    if (opts.platformPool === undefined) throw new DomainError("INTERNAL", "no platform database");
    return opts.platformPool;
  };

  app.get(BASE, async (c) => {
    const q = ListQuery.safeParse(c.req.query());
    if (!q.success) invalid(q.error.issues, "query");
    const { limit, after, ...filter } = q.data;
    const params: unknown[] = [];
    const where = conditions(filter, params);
    if (after !== undefined) {
      const k = decodeCursor(after);
      params.push(k.at, k.id);
      where.push(
        `(failed_at, id) < ($${String(params.length - 1)}::timestamptz, $${String(params.length)}::uuid)`,
      );
    }
    params.push(limit + 1);
    // Keyset on (failed_at, id). Indexes: dead_letters_tenant_status_idx / dead_letters_status_idx / dead_letters_failed_idx.
    const rows = await withPlatformTx(
      platformPool(),
      { reason: "list dead letters", requestId: c.get("requestId"), actorId: actor(c) },
      (tx) =>
        tx.query<ListRow>(
          `select ${LIST_COLS} from infra.dead_letters ${where.length === 0 ? "" : `where ${where.join(" and ")}`}
            order by failed_at desc, id desc limit $${String(params.length)}`,
          params,
        ),
    );
    const page = rows.rows.slice(0, limit);
    const last = page.at(-1);
    return c.json({
      items: page.map(view),
      nextCursor:
        rows.rows.length > limit && last !== undefined
          ? encodeCursor(last.failed_key, last.id)
          : null,
    });
  });

  app.get(`${BASE}/:tenantId/:id`, async (c) => {
    const ref = Ref.safeParse({ tenantId: c.req.param("tenantId"), id: c.req.param("id") });
    if (!ref.success) throw new DomainError("NOT_FOUND", "Not found");
    const userId = actor(c);
    const requestId = c.get("requestId");
    const row = await withPlatformTx(
      platformPool(),
      { reason: "view dead letter", requestId, actorId: userId },
      async (tx) => {
        const r = await tx.query<
          ListRow & { payload: unknown; topic: string | null; headers: unknown }
        >(
          `select ${LIST_COLS}, payload, topic, headers from infra.dead_letters where tenant_id = $1 and id = $2`,
          [ref.data.tenantId, ref.data.id],
        );
        const found = r.rows[0];
        if (found === undefined) throw new DomainError("NOT_FOUND", "Not found");
        // Reading a tenant's payload cross-tenant is itself audited (who looked, when); the payload is never copied into the row.
        await auditPerTenant(tx, [found], {
          action: "infra.dead_letter.viewed",
          actorId: userId,
          reason: "view dead letter",
          requestId,
        });
        return found;
      },
    );
    return c.json({ ...view(row), topic: row.topic, headers: row.headers, payload: row.payload });
  });

  /** Replay request and discard share target selection; only the UPDATE differs. */
  const batch = (kind: "replay" | "discard") => async (c: Context<AppEnv>) => {
    const header = c.req.header(IDEMPOTENCY_HEADER);
    if (header === undefined || !KEY_RE.test(header))
      throw new DomainError("VALIDATION_FAILED", `${IDEMPOTENCY_HEADER} header is required`);
    const body = BatchBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) invalid(body.error.issues, "request");
    const b = body.data;
    if ((b.ids === undefined) === (b.filter === undefined))
      throw new DomainError("VALIDATION_FAILED", "send exactly one of ids or filter");
    const userId = actor(c);
    const requestId = c.get("requestId");
    const path = `${BASE}/${kind}`;
    const key = `dl:${createHash("sha256").update(`${userId}:${header}`).digest("hex")}`;
    const hash = requestHash("POST", path, body.data);
    const stored = await withPlatformTx(
      platformPool(),
      { reason: b.reason, requestId, actorId: userId },
      async (tx) => {
        await tx.query("select set_config('app.tenant_id', $1, true)", [PLATFORM_SCOPE]);
        const lock = await lockIdempotencyKey(tx, { key, requestHash: hash });
        if (lock.state === "replay") return { bodyText: lock.response.bodyText, replayed: true };
        if (lock.state === "mismatch")
          throw new DomainError(
            "IDEMPOTENCY_MISMATCH",
            `${IDEMPOTENCY_HEADER} was used with a different request`,
          );
        // Flag lock before any dead-letter row: a flip waits for this batch, and both lock in the same order.
        if (!(await platformWritesEnabled(tx)))
          throw new DomainError("CONFLICT", "Platform writes are switched off");
        await tx.query("select set_config('app.tenant_id', '', true)");
        const result = await (async () => {
          // Target set: open rows only (replay also needs the stored envelope and no pending request).
          const params: unknown[] = [];
          const where = ["status = 'open'"];
          if (kind === "replay") where.push("type is not null", "replay_requested_at is null");
          let limit = MAX_BATCH + 1;
          if (b.ids !== undefined) {
            params.push(
              b.ids.map((i) => i.tenantId),
              b.ids.map((i) => i.id),
            );
            where.push(`(tenant_id, id) in (select * from unnest($1::uuid[], $2::uuid[]))`);
            limit = b.ids.length;
          } else if (b.filter !== undefined) {
            where.push(...conditions(b.filter, params));
          }
          params.push(limit);
          // Index: dead_letters_pkey (ids) / dead_letters_tenant_status_idx / dead_letters_status_idx (filter).
          const picked = await tx.query<{ tenant_id: string; id: string }>(
            `select tenant_id, id from infra.dead_letters where ${where.join(" and ")}
              order by failed_at, id limit $${String(params.length)}`,
            params,
          );
          const more = picked.rows.length > MAX_BATCH;
          const rows = picked.rows.slice(0, MAX_BATCH);
          if (rows.length === 0) return { done: 0, more: false };
          const set =
            kind === "replay"
              ? "replay_requested_at = now(), replay_requested_by = $3, replay_reason = $4"
              : "status = 'discarded', resolved_by = $3, resolved_at = now(), discard_reason = $4, replay_requested_at = null";
          const updated = await tx.query<{ tenant_id: string }>(
            `update infra.dead_letters set ${set}
              where (tenant_id, id) in (select * from unnest($1::uuid[], $2::uuid[])) and status = 'open'
              returning tenant_id`,
            [rows.map((r) => r.tenant_id), rows.map((r) => r.id), userId, b.reason],
          );
          await auditPerTenant(tx, updated.rows, {
            action:
              kind === "replay"
                ? "infra.dead_letter.replay_requested"
                : "infra.dead_letter.discarded",
            actorId: userId,
            reason: b.reason,
            requestId,
            ...(b.filter === undefined ? {} : { filter: b.filter }),
          });
          return { done: updated.rows.length, more };
        })();
        const out =
          kind === "replay"
            ? { requested: result.done, more: result.more }
            : { discarded: result.done, more: result.more };
        const bodyText = JSON.stringify(out);
        await tx.query("select set_config('app.tenant_id', $1, true)", [PLATFORM_SCOPE]);
        await saveIdempotencyResponse(tx, {
          key,
          requestHash: hash,
          response: { status: 200, bodyText, headers: {} },
          ttlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
        });
        return { bodyText, replayed: false };
      },
    );
    return c.body(stored.bodyText, 200, {
      "content-type": "application/json; charset=UTF-8",
      ...(stored.replayed ? { [REPLAYED_HEADER]: "true" } : {}),
    });
  };
  app.post(`${BASE}/replay`, batch("replay"));
  app.post(`${BASE}/discard`, batch("discard"));
}
