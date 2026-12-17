import {
  BILLING_TOPIC,
  EntitlementsChangedV1,
  SubscriptionStatusChangedV1,
  SubscriptionSuspensionDueV1,
} from "@wise-biz/contracts";
import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";

import type { Q } from "./usage.ts";
import type { SubscriptionStatus } from "@wise-biz/entitlements";
import type pg from "pg";

/** Platform timings (billing.settings). Days. `invoiceDueDays` is read by invoicing (#31), kept here with the rest. */
export interface LifecycleSettings {
  readonly invoiceDueDays: number;
  readonly pastDueDays: number;
  readonly graceDays: number;
  readonly suspensionNoticeDays: number;
}

export const DEFAULT_SETTINGS: LifecycleSettings = {
  invoiceDueDays: 7,
  pastDueDays: 3,
  graceDays: 14,
  suspensionNoticeDays: 3,
};

const KEYS: Record<string, keyof LifecycleSettings> = {
  invoice_due_days: "invoiceDueDays",
  past_due_days: "pastDueDays",
  grace_days: "graceDays",
  suspension_notice_days: "suspensionNoticeDays",
};

export async function readSettings(q: Q): Promise<LifecycleSettings> {
  const r = await q.query("select key, value from billing.settings");
  const out: { -readonly [K in keyof LifecycleSettings]: number } = { ...DEFAULT_SETTINGS };
  for (const row of r.rows) {
    const k = KEYS[String(row.key)];
    if (k !== undefined) out[k] = Number(row.value);
  }
  return out;
}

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

const DAY = 86_400_000;
const plus = (d: Date, days: number): Date => new Date(d.getTime() + days * DAY);

/**
 * The one lifecycle rule, pure. trial end without a plan -> grace; unpaid invoice past its due date -> past due;
 * past due for `pastDueDays` -> grace; grace for `graceDays` -> suspended. One step per call: a tenant the job missed
 * for a long time catches up one step per run. Grace also asks for one notice `suspensionNoticeDays` before the end.
 * `due_subscriptions` (0004) repeats the same conditions in SQL as the scan filter.
 */
export function nextStep(s: SubscriptionFacts, cfg: LifecycleSettings, now: Date): Step | null {
  switch (s.status) {
    case "trialing":
      return s.trialEndsAt !== null && s.trialEndsAt <= now
        ? { kind: "transition", to: "grace", nextStepAt: plus(now, cfg.graceDays) }
        : null;
    case "active":
      return s.paymentDueAt !== null && s.paymentDueAt <= now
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

export interface LifecycleDeps {
  /** wb_worker pool: finds work through `billing.due_subscriptions` (ids only), writes in tenant transactions. */
  readonly pool: pg.Pool;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  readonly logger?: { error(obj: object, msg?: string): void };
}

export interface LifecycleResult {
  readonly transitions: number;
  readonly notices: number;
}

const BATCH = 200;
const SYSTEM_ACTOR = "00000000-0000-7000-8000-000000000001";

interface Locked {
  id: string;
  status: SubscriptionStatus;
  trial_ends_at: Date | null;
  payment_due_at: Date | null;
  status_since: Date;
  suspension_notice_sent_at: Date | null;
}

/**
 * Moves due subscriptions one step (see `nextStep`). Idempotent: the row is locked and re-evaluated in its own tenant
 * transaction, so a second worker or a re-run finds nothing due. Each transition writes the status, an audit row and
 * outbox events (status_changed for the owner notice, entitlements.changed so every cache reloads) in that transaction.
 * The notice is a column stamp, so it goes out once per grace period.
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
        { tenantId, userId: SYSTEM_ACTOR, requestId: "job-subscription-lifecycle" },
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
          const at = now.toISOString();
          const envelope = {
            source: "workers/billing",
            tenantId,
            time: at,
            correlationId: "job-subscription-lifecycle",
            actor: { type: "system" as const, id: "billing-jobs" },
          };
          const outbox = (e: { id: string; type: string; version: number }, payload: unknown) => ({
            id: e.id,
            topic: BILLING_TOPIC,
            key: tenantId,
            type: e.type,
            version: e.version,
            payload,
          });
          if (step.kind === "notice") {
            await tx.query(
              `update billing.subscriptions set suspension_notice_sent_at = $2 where tenant_id = $1`,
              [tenantId, now],
            );
            const e = SubscriptionSuspensionDueV1.parse({
              ...envelope,
              id: deps.ids.uuidv7(),
              type: SubscriptionSuspensionDueV1.type,
              version: SubscriptionSuspensionDueV1.version,
              subject: tenantId,
              data: { tenantId, suspendsAt: step.suspendsAt.toISOString() },
            });
            await appendOutbox(tx, [outbox(e, e)]);
            await appendAudit(tx, [
              {
                actorType: "system",
                actorId: SYSTEM_ACTOR,
                action: "billing.subscription.suspension_notice",
                entity: "billing.subscription",
                entityId: row.id,
                after: { suspendsAt: step.suspendsAt.toISOString() },
                requestId: "job-subscription-lifecycle",
              },
            ]);
            return "notice" as const;
          }
          // Index: subscriptions_tenant_uq. The BEFORE UPDATE trigger bumps entitlements_version on a status change.
          const u = await tx.query<{ entitlements_version: number }>(
            `update billing.subscriptions
                set status = $2, status_since = $3, suspension_notice_sent_at = null
              where tenant_id = $1 returning entitlements_version`,
            [tenantId, step.to, now],
          );
          const changed = SubscriptionStatusChangedV1.parse({
            ...envelope,
            id: deps.ids.uuidv7(),
            type: SubscriptionStatusChangedV1.type,
            version: SubscriptionStatusChangedV1.version,
            subject: tenantId,
            data: {
              tenantId,
              from: row.status,
              to: step.to,
              nextStepAt: step.nextStepAt === null ? null : step.nextStepAt.toISOString(),
            },
          });
          const ent = EntitlementsChangedV1.parse({
            ...envelope,
            id: deps.ids.uuidv7(),
            type: EntitlementsChangedV1.type,
            version: EntitlementsChangedV1.version,
            subject: tenantId,
            data: { tenantId, version: u.rows[0]?.entitlements_version ?? 1 },
          });
          await appendOutbox(tx, [outbox(changed, changed), outbox(ent, ent)]);
          await appendAudit(tx, [
            {
              actorType: "system",
              actorId: SYSTEM_ACTOR,
              action: "billing.subscription.status_changed",
              entity: "billing.subscription",
              entityId: row.id,
              before: { status: row.status },
              after: { status: step.to },
              requestId: "job-subscription-lifecycle",
            },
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
  return { transitions, notices };
}

const defaultLogger = {
  error: (obj: object, msg?: string) => {
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`);
  },
};
