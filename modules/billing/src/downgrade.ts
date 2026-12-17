import {
  BILLING_TOPIC,
  EntitlementsChangedV1,
  SubscriptionDowngradedV1,
} from "@wise-biz/contracts";
import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";
import { resolveEntitlements } from "@wise-biz/entitlements";

import type { Limit, PlanFeature } from "@wise-biz/entitlements";
import type pg from "pg";

export interface DowngradeDeps {
  /** wb_worker pool: finds work through `billing.due_downgrades` (ids only), writes in tenant transactions. */
  readonly pool: pg.Pool;
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
  readonly logger?: { error(obj: object, msg?: string): void };
}

const BATCH = 200;
const SYSTEM_ACTOR = "00000000-0000-7000-8000-000000000001";
const REQUEST = "job-billing-downgrade";
const CAPS = { branches: "branches.max", terminals: "terminals.max", users: "users.max" } as const;

const limitOf = (v: number | null, unlimited: boolean): Limit | undefined =>
  unlimited ? "unlimited" : (v ?? undefined);

/**
 * Applies scheduled downgrades that reached their effective time. Idempotent: each row is locked and re-checked in its
 * own tenant transaction, so a second worker or a re-run finds nothing pending. The plan change, an audit row, the
 * entitlements-changed event and the downgraded event (carrying the new caps, for tenancy and devices to suspend the
 * excess) share one transaction. The version bump is the subscriptions trigger's.
 */
export async function runDowngrades(deps: DowngradeDeps): Promise<number> {
  const now = deps.now();
  // Index: subscriptions_pending_idx (partial) inside the SECURITY DEFINER scan.
  const due = await deps.pool.query<{ tenant_id: string }>(
    "select tenant_id from billing.due_downgrades($1, $2)",
    [now, BATCH],
  );
  let applied = 0;
  for (const { tenant_id: tenantId } of due.rows) {
    try {
      const done = await withTenantTx(
        deps.pool,
        { tenantId, userId: SYSTEM_ACTOR, requestId: REQUEST },
        async (tx) => {
          // Index: subscriptions_tenant_uq. FOR UPDATE: two workers cannot both apply.
          const s = await tx.query<{
            id: string;
            plan_id: string;
            pending_plan_id: string;
            status: "trialing" | "active" | "past_due" | "grace" | "suspended" | "canceled";
          }>(
            `select id, plan_id, pending_plan_id, status from billing.subscriptions
              where tenant_id = $1 and pending_plan_id is not null and pending_effective_at <= $2 for update`,
            [tenantId, now],
          );
          const sub = s.rows[0];
          if (sub === undefined) return false;
          const [features, grants] = await Promise.all([
            // Index: plan_features_pkey (plan_id, key).
            tx.query<{
              key: string;
              enabled: boolean;
              limit_value: number | null;
              unlimited: boolean;
            }>(
              "select key, enabled, limit_value, unlimited from billing.plan_features where plan_id = $1",
              [sub.pending_plan_id],
            ),
            // Index: entitlement_grants_tenant_idx.
            tx.query<{
              key: string;
              enabled: boolean;
              limit_value: number | null;
              unlimited: boolean;
              starts_at: Date;
              ends_at: Date | null;
            }>(
              `select key, enabled, limit_value, unlimited, starts_at, ends_at
                 from billing.entitlement_grants where tenant_id = $1`,
              [tenantId],
            ),
          ]);
          const feature = (r: {
            key: string;
            enabled: boolean;
            limit_value: number | null;
            unlimited: boolean;
          }): PlanFeature => {
            const limit = limitOf(r.limit_value, r.unlimited);
            return { key: r.key, enabled: r.enabled, ...(limit === undefined ? {} : { limit }) };
          };
          // Status "active": the caps of the new plan, not the dunning state, decide what stays.
          const resolved = resolveEntitlements({
            planFeatures: features.rows.map(feature),
            grants: grants.rows.map((g) => ({
              ...feature(g),
              startsAt: g.starts_at.getTime(),
              endsAt: g.ends_at === null ? null : g.ends_at.getTime(),
            })),
            status: "active",
            now: now.getTime(),
          });
          const cap = (key: string): number | null => {
            const e = resolved.features.get(key);
            if (e === undefined || !e.enabled || e.limit === undefined)
              return e?.enabled ? null : 0;
            return e.limit === "unlimited" ? null : e.limit;
          };
          const limits = {
            branches: cap(CAPS.branches),
            terminals: cap(CAPS.terminals),
            users: cap(CAPS.users),
          };
          // The trigger bumps entitlements_version on the plan change.
          const u = await tx.query<{ entitlements_version: number; code: string }>(
            `update billing.subscriptions s
                set plan_id = pending_plan_id, pending_plan_id = null, pending_effective_at = null
               from billing.plans p
              where s.tenant_id = $1 and p.id = s.pending_plan_id
              returning s.entitlements_version, p.code`,
            [tenantId],
          );
          const row = u.rows[0];
          if (row === undefined) return false;
          // The downgraded event is a full envelope (tenancy and devices parse it); entitlements.changed stays a bare
          // payload like every other billing emit.
          const downId = deps.ids.uuidv7();
          const down = SubscriptionDowngradedV1.parse({
            id: downId,
            type: SubscriptionDowngradedV1.type,
            version: SubscriptionDowngradedV1.version,
            source: "workers/billing",
            tenantId,
            subject: tenantId,
            time: now.toISOString(),
            correlationId: REQUEST,
            actor: { type: "system", id: "billing-downgrade" },
            data: { tenantId, planCode: row.code, limits },
          });
          await appendOutbox(tx, [
            {
              id: downId,
              topic: BILLING_TOPIC,
              key: tenantId,
              type: SubscriptionDowngradedV1.type,
              version: SubscriptionDowngradedV1.version,
              payload: down,
            },
            {
              id: deps.ids.uuidv7(),
              topic: BILLING_TOPIC,
              key: tenantId,
              type: EntitlementsChangedV1.type,
              version: EntitlementsChangedV1.version,
              payload: { tenantId, version: row.entitlements_version },
            },
          ]);
          await appendAudit(tx, [
            {
              actorType: "system",
              actorId: SYSTEM_ACTOR,
              action: "billing.subscription.downgraded",
              entity: "billing.subscription",
              entityId: sub.id,
              before: { planId: sub.plan_id },
              after: { planId: sub.pending_plan_id, planCode: row.code, limits },
              requestId: REQUEST,
            },
          ]);
          return true;
        },
      );
      if (done) applied += 1;
    } catch (err) {
      (deps.logger ?? defaultLogger).error(
        { tenant_id: tenantId, err: err instanceof Error ? err.message : String(err) },
        "scheduled downgrade failed; the next run retries it",
      );
    }
  }
  return applied;
}

const defaultLogger = {
  error: (obj: object, msg?: string) => {
    process.stderr.write(`${JSON.stringify({ level: "error", msg, ...obj })}\n`);
  },
};
