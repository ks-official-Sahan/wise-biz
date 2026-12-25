import { createHash } from "node:crypto";

import { appendAudit, lockIdempotencyKey, saveIdempotencyResponse } from "@wise-biz/db";
import { withPlatformTx } from "@wise-biz/db/platform";
import { DomainError } from "@wise-biz/errors";
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  IDEMPOTENCY_HEADER,
  REPLAYED_HEADER,
  requestHash,
  requireUser,
} from "@wise-biz/module-kit";
import { z } from "zod";

import { PLATFORM_SCOPE, auditPerTenant, staffOnly } from "./dead-letters.ts";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { TxHandle } from "@wise-biz/db";
import type { AppEnv } from "@wise-biz/module-kit";
import type pg from "pg";

const PATH = "/v1/platform/flags/platform-writes";
const FLAG = "platform_writes";
/**
 * Scope of the flip's audit row. Not the nil UUID that holds the flag and idempotency keys: the audit chainer only
 * seals UUIDv7 scopes above nil. No tenant can have this id (a real UUIDv7 carries a non-zero time).
 */
export const PLATFORM_AUDIT_SCOPE = "00000000-0000-7000-8000-000000000000";
const KEY_RE = /^[A-Za-z0-9_-]{8,255}$/;
const Body = z.strictObject({
  enabled: z.boolean(),
  reason: z
    .string()
    .max(200)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
    .refine((v) => v.trim() !== "", "required"),
});

const scope = (tx: TxHandle, tenantId: string) =>
  tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);

/** Drop every replay request that was not sent yet. Index: dead_letters_replay_idx. */
async function cancelQueuedReplays(
  tx: TxHandle,
  base: { actorId: string; reason: string; requestId: string },
): Promise<number> {
  await scope(tx, ""); // The platform policy on dead letters requires no tenant.
  const r = await tx.query<{ tenant_id: string }>(
    `update infra.dead_letters
        set replay_requested_at = null, replay_requested_by = null, replay_reason = null
      where status = 'open' and replay_requested_at is not null
      returning tenant_id`,
  );
  await auditPerTenant(tx, r.rows, { ...base, action: "infra.dead_letter.replay_cancelled" });
  return r.rows.length;
}

/**
 * The platform write kill switch (infra 0008). Staff only. It is exempt from the switch itself (it must turn writes
 * back on) and from the write cap (it must work while Redis is down). Not snapshotted, so never restorable.
 */
export function mountPlatformFlagRoutes(
  app: OpenAPIHono<AppEnv>,
  platformPool: () => pg.Pool,
): void {
  app.use(PATH, staffOnly);

  app.get(PATH, async (c) => {
    const row = await withPlatformTx(
      platformPool(),
      {
        reason: "read platform flag",
        requestId: c.get("requestId"),
        actorId: requireUser(c).userId,
      },
      async (tx) => {
        await scope(tx, PLATFORM_SCOPE);
        // Index: platform_flags_pkey.
        const r = await tx.query<{
          enabled: boolean;
          updated_at: Date;
          updated_by: string | null;
        }>(
          "select enabled, updated_at, updated_by from infra.platform_flags where tenant_id = $1 and key = $2",
          [PLATFORM_SCOPE, FLAG],
        );
        return r.rows[0];
      },
    );
    // A missing row counts as off.
    return c.json({
      enabled: row?.enabled === true,
      updatedAt: row?.updated_at.toISOString() ?? null,
      updatedBy: row?.updated_by ?? null,
    });
  });

  app.post(PATH, async (c) => {
    const header = c.req.header(IDEMPOTENCY_HEADER);
    if (header === undefined || !KEY_RE.test(header))
      throw new DomainError("VALIDATION_FAILED", `${IDEMPOTENCY_HEADER} header is required`);
    const body = Body.safeParse(await c.req.json().catch(() => null));
    if (!body.success)
      throw new DomainError("VALIDATION_FAILED", "invalid request", {
        fieldErrors: body.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    const { enabled, reason } = body.data;
    const actorId = requireUser(c).userId;
    const requestId = c.get("requestId");
    const key = `flag:${createHash("sha256").update(`${actorId}:${header}`).digest("hex")}`;
    const hash = requestHash("POST", PATH, body.data);
    const stored = await withPlatformTx(
      platformPool(),
      { reason, requestId, actorId },
      async (tx) => {
        await scope(tx, PLATFORM_SCOPE);
        const lock = await lockIdempotencyKey(tx, { key, requestHash: hash });
        if (lock.state === "replay") return { bodyText: lock.response.bodyText, replayed: true };
        if (lock.state === "mismatch")
          throw new DomainError(
            "IDEMPOTENCY_MISMATCH",
            `${IDEMPOTENCY_HEADER} was used with a different request`,
          );
        // The row lock waits for every in-flight write, which can outlast the role's 15 s.
        await tx.query("set local statement_timeout = '60s'");
        const cur = await tx.query<{ enabled: boolean }>(
          "select enabled from infra.platform_flags where tenant_id = $1 and key = $2 for update",
          [PLATFORM_SCOPE, FLAG],
        );
        const was = cur.rows[0]?.enabled;
        if (was === undefined) throw new DomainError("INTERNAL", "platform flag is missing");
        await tx.query(
          "update infra.platform_flags set enabled = $3, updated_by = $4, updated_at = now() where tenant_id = $1 and key = $2",
          [PLATFORM_SCOPE, FLAG, enabled, actorId],
        );
        // Turning on again also drops what was requested while off: nothing queued around an outage goes out.
        const cancelledReplays =
          enabled && was ? 0 : await cancelQueuedReplays(tx, { actorId, reason, requestId });
        await scope(tx, PLATFORM_AUDIT_SCOPE);
        await appendAudit(tx, [
          {
            actorType: "user",
            actorId,
            action: "infra.platform_flag.set",
            entity: "infra.platform_flag",
            before: { enabled: was },
            after: { flag: FLAG, enabled, cancelledReplays },
            reason,
            requestId,
          },
        ]);
        const bodyText = JSON.stringify({ enabled, cancelledReplays });
        await scope(tx, PLATFORM_SCOPE);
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
  });
}
