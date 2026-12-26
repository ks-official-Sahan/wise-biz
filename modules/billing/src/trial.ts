import { createHash } from "node:crypto";

import { ExtendTrialBody, MAX_TRIAL_DAYS, RestoreSnapshotBody } from "@wise-biz/contracts";
import {
  appendOutbox,
  changedRows,
  isUuidV7,
  lockIdempotencyKey,
  readSnapshot,
  saveIdempotencyResponse,
  writeSnapshot,
} from "@wise-biz/db";
import { withPlatformTx } from "@wise-biz/db/platform";
import { DomainError } from "@wise-biz/errors";
import { DEFAULT_IDEMPOTENCY_TTL_MS, IDEMPOTENCY_HEADER, requestHash } from "@wise-biz/module-kit";
import { z } from "zod";

import { subscriptionEvents } from "./events.ts";
import { guardPlatformWrite } from "./write-guard.ts";

import type { OutboxEvent, Restorable, RestorableKind, TxHandle } from "@wise-biz/db";
import type { ModuleDeps } from "@wise-biz/module-kit";
import type { CapStore } from "@wise-biz/rate-limit";
import type pg from "pg";

/**
 * Platform commands that write snapshots (ADR 0054). The caller has already authorized a platform admin; each command
 * validates, then runs ONE wb_platform transaction: idempotency, write cap and kill switch, write, audit, snapshot,
 * outbox.
 */

export type PlatformDeps = Pick<ModuleDeps, "clock" | "ids" | "idempotencyTtlMs"> & {
  readonly pool: pg.Pool;
  /** Redis write cap. Undefined refuses every new write. */
  readonly writeCap: CapStore | undefined;
};
export interface PlatformCommand {
  readonly userId: string;
  readonly requestId: string;
  readonly idempotencyKey: string | undefined;
  /** Parsed JSON, not yet validated. */
  readonly input: unknown;
}
export interface PlatformResult {
  readonly tenantId: string;
  /** Stored and replayed byte for byte. */
  readonly bodyText: string;
  readonly replayed: boolean;
}

const BASE = "/v1/platform/billing";
const KEY_RE = /^[A-Za-z0-9_-]{8,255}$/;
const MAX_KEY_LENGTH = 255;
/** wb_platform may only touch idempotency rows of this scope (infra 0006). */
const PLATFORM_SCOPE = "00000000-0000-0000-0000-000000000000";
const KIND: RestorableKind = "billing.trial.extend";

const scope = (tx: TxHandle, tenantId: string) =>
  tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);

async function platformCommand<B extends { tenantId: string; reason: string }>(
  deps: PlatformDeps,
  cmd: PlatformCommand,
  path: string,
  schema: z.ZodType<B>,
  handler: (tx: TxHandle, body: B) => Promise<{ body: object; events: OutboxEvent[] }>,
): Promise<PlatformResult> {
  const parsed = schema.safeParse(cmd.input);
  if (!parsed.success)
    throw new DomainError("VALIDATION_FAILED", "invalid request", {
      fieldErrors: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  const b = parsed.data;
  if (!isUuidV7(b.tenantId))
    throw new DomainError("VALIDATION_FAILED", "tenantId must be a UUIDv7");
  const header = cmd.idempotencyKey;
  if (header === undefined)
    throw new DomainError("VALIDATION_FAILED", `${IDEMPOTENCY_HEADER} header is required`);
  if (!KEY_RE.test(header))
    throw new DomainError(
      "VALIDATION_FAILED",
      `${IDEMPOTENCY_HEADER} must be 8-255 characters of [A-Za-z0-9_-]`,
    );
  if (`${cmd.userId}:${header}`.length > MAX_KEY_LENGTH)
    throw new DomainError(
      "VALIDATION_FAILED",
      `${IDEMPOTENCY_HEADER} is too long (actor-scoped key must be at most ${String(MAX_KEY_LENGTH)} characters)`,
    );
  // One platform scope holds every tenant's keys, so the tenant and actor are part of the key.
  const key = `billing:${createHash("sha256").update(`${b.tenantId}:${cmd.userId}:${header}`).digest("hex")}`;
  const hash = requestHash("POST", path, cmd.input);
  return withPlatformTx(
    deps.pool,
    // The body schema allows an all-blank reason, withPlatformTx does not; the audit row keeps the body's own.
    {
      reason: b.reason.trim() === "" ? "platform billing write" : b.reason,
      requestId: cmd.requestId,
      actorId: cmd.userId,
    },
    async (tx) => {
      await scope(tx, PLATFORM_SCOPE);
      const lock = await lockIdempotencyKey(tx, { key, requestHash: hash });
      if (lock.state === "replay")
        return { tenantId: b.tenantId, bodyText: lock.response.bodyText, replayed: true };
      if (lock.state === "mismatch")
        throw new DomainError(
          "IDEMPOTENCY_MISMATCH",
          `${IDEMPOTENCY_HEADER} was used with a different request`,
        );
      await guardPlatformWrite(tx, { writeCap: deps.writeCap, userId: cmd.userId });
      await scope(tx, b.tenantId);
      const result = await handler(tx, b);
      await appendOutbox(tx, result.events);
      const bodyText = JSON.stringify(result.body);
      await scope(tx, PLATFORM_SCOPE);
      await saveIdempotencyResponse(tx, {
        key,
        requestHash: hash,
        response: { status: 200, bodyText, headers: {} },
        ttlMs: deps.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS,
      });
      return { tenantId: b.tenantId, bodyText, replayed: false };
    },
  );
}

const events = (deps: PlatformDeps, cmd: PlatformCommand, tenantId: string, version: number) =>
  subscriptionEvents(
    {
      tenantId,
      now: new Date(deps.clock.now()),
      ids: deps.ids,
      requestId: cmd.requestId,
      actor: { type: "user", id: cmd.userId },
    },
    { from: null, to: null, cause: "platform", version },
  );

/** The only image a trial extension can have written. Anything else is corrupt and must never reach the UPDATE. */
const TrialRows = z.tuple([
  z.strictObject({
    key: z.literal("subscription"),
    values: z.strictObject({ trial_ends_at: z.iso.datetime() }),
  }),
]);

/** The trial end is the one business column a trial extension owns; version and updated_at are not captured. */
const trialSnapshot: Restorable = {
  async capture(tx, tenantId) {
    // Index: a tenant_id one (subscriptions_tenant_uq or subscriptions_plan_idx).
    const r = await tx.query<{ trial_ends_at: string | null }>(
      `select to_char(trial_ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as trial_ends_at
         from billing.subscriptions where tenant_id = $1 for update`,
      [tenantId],
    );
    return r.rows.map((values) => ({ key: "subscription", values }));
  },
  async restore(tx, tenantId, rows) {
    const parsed = TrialRows.safeParse(rows);
    if (!parsed.success) throw new DomainError("INTERNAL", "invalid trial before-image");
    // Same rule as extend: only on a trial, and never past the cap counted from created_at.
    const r = await tx.query<{ version: number }>(
      `update billing.subscriptions
          set trial_ends_at = $2::timestamptz, entitlements_version = entitlements_version + 1, updated_at = now()
        where tenant_id = $1 and status = 'trialing' and trial_ends_at is not null
          and $2::timestamptz <= created_at + make_interval(days => $3)
        returning entitlements_version as version`,
      [tenantId, parsed.data[0].values.trial_ends_at, MAX_TRIAL_DAYS],
    );
    const version = r.rows[0]?.version;
    if (version === undefined)
      throw new DomainError(
        "CONFLICT",
        `Cannot restore: the tenant is not on a trial, or the old end exceeds ${String(MAX_TRIAL_DAYS)} days in total`,
      );
    return version;
  },
};

/** Explicit allowlist: a snapshot of any other kind is refused. */
const RESTORABLE: ReadonlyMap<RestorableKind, Restorable> = new Map([[KIND, trialSnapshot]]);

export function extendTrial(deps: PlatformDeps, cmd: PlatformCommand): Promise<PlatformResult> {
  return platformCommand(deps, cmd, `${BASE}/trial/extend`, ExtendTrialBody, async (tx, b) => {
    const before = await trialSnapshot.capture(tx, b.tenantId);
    if (before.length === 0) throw new DomainError("NOT_FOUND", "Tenant has no subscription");
    // One conditional UPDATE enforces the cap: total trial = created_at (the trial start) to the new end, <= 30 days.
    // Index: as in capture. The trigger does not bump on trial_ends_at, so the version is bumped here.
    const r = await tx.query<{ before: Date | null; after: Date; version: number }>(
      `update billing.subscriptions s
         set trial_ends_at = s.trial_ends_at + make_interval(days => $2),
             entitlements_version = s.entitlements_version + 1, updated_at = now()
       from (select trial_ends_at as before from billing.subscriptions where tenant_id = $1) o
       where s.tenant_id = $1 and s.status = 'trialing' and s.trial_ends_at is not null
         and s.trial_ends_at + make_interval(days => $2) <= s.created_at + make_interval(days => $3)
       returning o.before, s.trial_ends_at as after, s.entitlements_version as version`,
      [b.tenantId, b.days, MAX_TRIAL_DAYS],
    );
    const row = r.rows[0];
    if (row === undefined) {
      const cur = await tx.query<{ status: string; trial_ends_at: Date | null }>(
        "select status, trial_ends_at from billing.subscriptions where tenant_id = $1",
        [b.tenantId],
      );
      if (cur.rows[0]?.status !== "trialing" || cur.rows[0].trial_ends_at === null)
        throw new DomainError("CONFLICT", "Tenant is not on a trial");
      throw new DomainError(
        "VALIDATION_FAILED",
        `A trial cannot exceed ${String(MAX_TRIAL_DAYS)} days in total`,
      );
    }
    const snapshotId = deps.ids.uuidv7();
    await writeSnapshot(tx, {
      id: snapshotId,
      kind: KIND,
      before,
      after: await trialSnapshot.capture(tx, b.tenantId),
      audit: {
        actorType: "user",
        actorId: cmd.userId,
        action: "billing.trial.extended",
        entity: "billing.subscription",
        entityId: b.tenantId,
        before: { trialEndsAt: row.before },
        after: { trialEndsAt: row.after, days: b.days },
        reason: b.reason,
        requestId: cmd.requestId,
      },
    });
    return {
      body: { trialEndsAt: row.after.toISOString(), version: row.version, snapshotId },
      events: events(deps, cmd, b.tenantId, row.version),
    };
  });
}

/**
 * Compensating command: write a snapshot's before-images back, unless a captured row changed since (CONFLICT with one
 * error per row, nothing written). It takes its own snapshot, so it can be restored in turn.
 * A restore that shortens a trial is destructive by effect: one admin until P2-11c (#63) adds the two-person rule.
 */
export function restoreSnapshot(deps: PlatformDeps, cmd: PlatformCommand): Promise<PlatformResult> {
  return platformCommand(deps, cmd, `${BASE}/restore`, RestoreSnapshotBody, async (tx, b) => {
    const snapshot = await readSnapshot(tx, b.snapshotId);
    const owner = snapshot === null ? undefined : RESTORABLE.get(snapshot.kind);
    if (snapshot === null || owner === undefined)
      throw new DomainError("NOT_FOUND", "Snapshot not found");
    // capture() locks, so of two concurrent restores the second compares against the first one's result.
    const current = await owner.capture(tx, b.tenantId);
    const changed = changedRows(snapshot, current);
    if (changed.length > 0)
      throw new DomainError("CONFLICT", "Changed since the snapshot; nothing was restored", {
        // Keys and field names only: no row values leave in an error.
        fieldErrors: changed.map(({ key, fields }) => ({
          path: key,
          message: `changed since the snapshot: ${fields.join(", ")}`,
        })),
      });
    const version = await owner.restore(
      tx,
      b.tenantId,
      snapshot.rows.map((r) => ({ key: r.key, values: r.before })),
    );
    const after = await owner.capture(tx, b.tenantId);
    const snapshotId = deps.ids.uuidv7();
    await writeSnapshot(tx, {
      id: snapshotId,
      kind: snapshot.kind,
      restoredFrom: b.snapshotId,
      before: current,
      after,
      audit: {
        actorType: "user",
        actorId: cmd.userId,
        action: "billing.snapshot.restored",
        entity: "billing.subscription",
        entityId: b.tenantId,
        after: {
          rows: snapshot.rows.map((r) => ({ key: r.key, fields: Object.keys(r.before ?? {}) })),
          restoredFrom: b.snapshotId,
        },
        reason: b.reason,
        requestId: cmd.requestId,
      },
    });
    return {
      body: { snapshotId, restoredFrom: b.snapshotId, version },
      events: events(deps, cmd, b.tenantId, version),
    };
  });
}
