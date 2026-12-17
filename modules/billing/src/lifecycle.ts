import { SubscriptionSuspensionDueV1 } from "@wise-biz/contracts";
import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";

import { DAY_MS, billingEvent, subscriptionEvents } from "./events.ts";
import { runGrantExpiry } from "./grants.ts";
import { SYSTEM_ACTOR, defaultLogger, readSettings } from "./settings.ts";

import type { EventEnv } from "./events.ts";
import type { LifecycleDeps, LifecycleSettings } from "./settings.ts";
import type { Q } from "./usage.ts";
import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type { SubscriptionStatus } from "@wise-biz/entitlements";
import type { AuditDraft } from "@wise-biz/module-kit";

export { DEFAULT_SETTINGS, SYSTEM_ACTOR, readSettings } from "./settings.ts";
export type { LifecycleDeps, LifecycleSettings } from "./settings.ts";

export interface SubscriptionFacts {
  readonly status: SubscriptionStatus;
  readonly trialEndsAt: Date | null;
  readonly paymentDueAt: Date | null;
  readonly statusSince: Date;
  readonly noticeSentAt: Date | null;
}

export type Step =
  | {
      readonly kind: "transition";
      readonly to: SubscriptionStatus;
      readonly nextStepAt: Date | null;
    }
  | { readonly kind: "notice"; readonly suspendsAt: Date };

const plus = (d: Date, days: number): Date => new Date(d.getTime() + days * DAY_MS);

/**
 * The one lifecycle rule, pure. trial end without a plan -> grace; unpaid invoice, the day after its due date -> past due;
 * past due for `pastDueDays` -> grace; grace for `graceDays` -> suspended. One step per call: a tenant the job missed
 * for a long time catches up one step per run. Grace also asks for one notice `suspensionNoticeDays` before the end.
 * `due_subscriptions` (0010) repeats the same conditions in SQL as the scan filter.
 */
export function nextStep(s: SubscriptionFacts, cfg: LifecycleSettings, now: Date): Step | null {
  switch (s.status) {
    case "trialing":
      return s.trialEndsAt !== null && s.trialEndsAt <= now
        ? { kind: "transition", to: "grace", nextStepAt: plus(now, cfg.graceDays) }
        : null;
    case "active":
      // Past due from the day after the due date (spec), not the due instant itself.
      return s.paymentDueAt !== null && plus(s.paymentDueAt, 1) <= now
        ? { kind: "transition", to: "past_due", nextStepAt: plus(now, cfg.pastDueDays) }
        : null;
    case "past_due":
      return plus(s.statusSince, cfg.pastDueDays) <= now
        ? { kind: "transition", to: "grace", nextStepAt: plus(now, cfg.graceDays) }
        : null;
    case "grace": {
      const suspendsAt = plus(s.statusSince, cfg.graceDays);
      if (suspendsAt <= now) return { kind: "transition", to: "suspended", nextStepAt: null };
      if (s.noticeSentAt === null && plus(suspendsAt, -cfg.suspensionNoticeDays) <= now) {
        return { kind: "notice", suspendsAt };
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * True when the tenant's subscription is suspended or canceled. Billing port for the sales shift-open check.
 * Index: subscriptions_tenant_uq (tenant_id). A tenant with no subscription row is on the implicit trial: not suspended.
 */
export async function subscriptionSuspended(q: Q, tenantId: string): Promise<boolean> {
  const r = await q.query(
    "select 1 from billing.subscriptions where tenant_id = $1 and status in ('suspended', 'canceled')",
    [tenantId],
  );
  return r.rows.length > 0;
}

export interface LifecycleResult {
  readonly transitions: number;
  readonly notices: number;
  /** Grant-expiry step: owner notices sent and grants that lapsed (entitlements.changed published). */
  readonly grantNotices: number;
  readonly grantsLapsed: number;
}

const BATCH = 200;
const REQUEST = "job-subscription-lifecycle";

interface Locked {
  id: string;
  status: SubscriptionStatus;
  trial_ends_at: Date | null;
  payment_due_at: Date | null;
  status_since: Date;
  suspension_notice_sent_at: Date | null;
}

/**
 * The one status write: sets the status (trigger bumps entitlements_version), and returns the audit draft and the outbox events
 * (named state event or `changed`, plus `entitlements.changed`) for the caller to append in the same transaction. The lifecycle job and the
 * platform's manual suspend/reactivate both go through here. `hold` marks a by-hand suspension: a payment does not lift it.
 */
export async function applyTransition(
  tx: TxHandle,
  e: EventEnv,
  p: {
    row: { id: string; status: SubscriptionStatus };
    to: SubscriptionStatus;
    nextStepAt: Date | null;
    cause: "lifecycle" | "manual";
    hold?: boolean;
    reason?: string;
  },
): Promise<{ events: OutboxEvent[]; audit: AuditDraft }> {
  // Index: subscriptions_tenant_uq. The BEFORE UPDATE trigger bumps entitlements_version on a status change.
  const u = await tx.query<{ entitlements_version: number }>(
    `update billing.subscriptions
        set status = $2, status_since = $3, suspension_notice_sent_at = null, manual_hold = $4
      where tenant_id = $1 returning entitlements_version`,
    [e.tenantId, p.to, e.now, p.hold === true],
  );
  return {
    events: subscriptionEvents(e, {
      from: p.row.status,
      to: p.to,
      nextStepAt: p.nextStepAt,
      cause: "manual",
      version: u.rows[0]?.entitlements_version ?? 1,
    }),
    audit: {
      action: "billing.subscription.status_changed",
      entity: "billing.subscription",
      entityId: p.row.id,
      before: { status: p.row.status },
      after: { status: p.to, cause: p.cause },
      ...(p.reason === undefined ? {} : { reason: p.reason }),
    },
  };
}

/**
 * Moves due subscriptions one step (see `nextStep`). Idempotent: the row is locked and re-evaluated in its own tenant
 * transaction, so a second worker or a re-run finds nothing due. Each transition writes the status, an audit row and
 * outbox events (the named state event for the owner notice, entitlements.changed so every cache reloads) in that
 * transaction. The notice is a column stamp, so it goes out once per grace period.
 */
export async function runLifecycle(deps: LifecycleDeps): Promise<LifecycleResult> {
  const now = deps.now();
  const due = await deps.pool.query<{ tenant_id: string }>(
    "select tenant_id from billing.due_subscriptions($1, $2)",
    [now, BATCH],
  );
  let transitions = 0;
  let notices = 0;
  for (const { tenant_id: tenantId } of due.rows) {
    try {
      const done = await withTenantTx(
        deps.pool,
        { tenantId, userId: SYSTEM_ACTOR, requestId: REQUEST },
        async (tx) => {
          const cfg = await readSettings(tx);
          // Index: subscriptions_tenant_uq. FOR UPDATE: two workers cannot both take the step.
          const r = await tx.query<Locked>(
            `select id, status, trial_ends_at, payment_due_at, status_since, suspension_notice_sent_at
               from billing.subscriptions where tenant_id = $1 for update`,
            [tenantId],
          );
          const row = r.rows[0];
          if (row === undefined) return null;
          const step = nextStep(
            {
              status: row.status,
              trialEndsAt: row.trial_ends_at,
              paymentDueAt: row.payment_due_at,
              statusSince: row.status_since,
              noticeSentAt: row.suspension_notice_sent_at,
            },
            cfg,
            now,
          );
          if (step === null) return null;
          const env: EventEnv = {
            tenantId,
            now,
            ids: deps.ids,
            requestId: REQUEST,
            actor: { type: "system", id: SYSTEM_ACTOR },
            source: "workers/billing",
          };
          if (step.kind === "notice") {
            await tx.query(
              `update billing.subscriptions set suspension_notice_sent_at = $2 where tenant_id = $1`,
              [tenantId, now],
            );
            await appendOutbox(tx, [
              billingEvent(SubscriptionSuspensionDueV1, env, {
                tenantId,
                suspendsAt: step.suspendsAt.toISOString(),
              }),
            ]);
            await appendAudit(tx, [
              {
                actorType: "system",
                actorId: SYSTEM_ACTOR,
                action: "billing.subscription.suspension_notice",
                entity: "billing.subscription",
                entityId: row.id,
                after: { suspendsAt: step.suspendsAt.toISOString() },
                requestId: REQUEST,
              },
            ]);
            return "notice" as const;
          }
          const t = await applyTransition(tx, env, {
            row,
            to: step.to,
            nextStepAt: step.nextStepAt,
            cause: "lifecycle",
          });
          await appendOutbox(tx, t.events);
          await appendAudit(tx, [
            { ...t.audit, actorType: "system", actorId: SYSTEM_ACTOR, requestId: REQUEST },
          ]);
          return "transition" as const;
        },
      );
      if (done === "transition") transitions += 1;
      else if (done === "notice") notices += 1;
    } catch (err) {
      (deps.logger ?? defaultLogger).error(
        { tenant_id: tenantId, err: err instanceof Error ? err.message : String(err) },
        "subscription lifecycle step failed; the next run retries it",
      );
    }
  }
  const grants = await runGrantExpiry(deps);
  return { transitions, notices, grantNotices: grants.notices, grantsLapsed: grants.lapsed };
}
