import { withTenantTx } from "@wise-biz/db";
import { resolveEntitlements } from "@wise-biz/entitlements";
import { DomainError } from "@wise-biz/errors";

import { currentPeriod, readUsage, USAGE_KEYS } from "./usage.ts";

import type { UsageSummary } from "@wise-biz/contracts";
import type { TxHandle } from "@wise-biz/db";
import type {
  Grant,
  PlanFeature,
  ResolvedEntitlements,
  SubscriptionStatus,
} from "@wise-biz/entitlements";
import type { EntitlementPort } from "@wise-biz/module-kit";
import type pg from "pg";

/** The cacheable inputs. The resolver runs per call with the clock, so a grant's `ends_at` is honoured without an event. */
export interface EntitlementInputs {
  version: number;
  planCode: string;
  planName: string;
  status: SubscriptionStatus;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  planFeatures: PlanFeature[];
  grants: Grant[];
  /** True when the tenant has no subscription row yet and is treated as Trial (see TRIAL_CODE). */
  implicit: boolean;
}

export interface EntitlementStore extends EntitlementPort {
  /** Plan, status and effective entitlements for the Billing page. */
  /** This period's counters against the plan's quotas, for the Billing page. */
  usage(tenantId: string): Promise<UsageSummary>;
  summary(tenantId: string): Promise<{ inputs: EntitlementInputs; resolved: ResolvedEntitlements }>;
  /** Drop a tenant's cached inputs: the `billing.entitlements.changed` handler. `version` makes a stale event a no-op. */
  invalidate(tenantId: string, version?: number): void;
}

const TRIAL_CODE = "trial";
const PAYG_CODE = "payg";

interface Row {
  version: number | null;
  plan_code: string;
  plan_name: string;
  status: SubscriptionStatus | null;
  trial_ends_at: string | null;
  current_period_end: string | null;
  key: string | null;
  enabled: boolean | null;
  limit_value: number | null;
  unlimited: boolean | null;
}

/**
 * Two indexed reads in one read-only tenant tx: subscription (subscriptions_tenant_uq) joined to its plan's features
 * (plan_features_pkey), then the tenant's grants (entitlement_grants_tenant_idx). No row per request after the cache warms.
 *
 * shortcut: a tenant with no subscription row is treated as Trial (full P1) with no expiry, because tenant creation
 * does not provision a subscription yet. Upgrade: provision a trial subscription on tenant create, then make "no row"
 * resolve to `none`.
 */
export async function load(pool: pg.Pool, tenantId: string): Promise<EntitlementInputs> {
  return withTenantTx(pool, { tenantId, requestId: "entitlements" }, async (tx) => {
    const subs = await tx.query<{ plan_id: string }>(
      "select plan_id from billing.subscriptions where tenant_id = $1",
      [tenantId],
    );
    const planClause = subs.rows[0] ? "p.id = $2" : "p.code = $2 and p.tenant_id is null";
    const plan = await tx.query<Row>(
      `select s.entitlements_version as version, p.code as plan_code, p.name as plan_name, s.status,
              s.trial_ends_at, s.current_period_end, f.key, f.enabled, f.limit_value, f.unlimited
         from billing.plans p
         left join billing.subscriptions s on s.tenant_id = $1 and s.plan_id = p.id
         left join billing.plan_features f on f.plan_id = p.id
        where ${planClause}`,
      [tenantId, subs.rows[0]?.plan_id ?? TRIAL_CODE],
    );
    const grants = await tx.query<{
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
    );
    const head = plan.rows[0];
    if (head === undefined) throw new Error("billing plans are not seeded");
    const limit = (v: number | null, unlimited: boolean | null) =>
      unlimited === true ? ({ limit: "unlimited" } as const) : v === null ? {} : { limit: v };
    return {
      version: head.version ?? 0,
      planCode: head.plan_code,
      planName: head.plan_name,
      status: head.status ?? "trialing",
      trialEndsAt: head.trial_ends_at,
      currentPeriodEnd: head.current_period_end,
      implicit: subs.rows[0] === undefined,
      planFeatures: plan.rows.flatMap((r) =>
        r.key === null
          ? []
          : [{ key: r.key, enabled: r.enabled === true, ...limit(r.limit_value, r.unlimited) }],
      ),
      grants: grants.rows.map((g) => ({
        key: g.key,
        enabled: g.enabled,
        ...limit(g.limit_value, g.unlimited),
        startsAt: g.starts_at.getTime(),
        endsAt: g.ends_at === null ? null : g.ends_at.getTime(),
      })),
    };
  });
}

/**
 * Plan and status as `summary()` reports them, on the caller's transaction and without the plan's features: for platform
 * staff, whose role cannot read those. Run in that tenant's scope. Index: subscriptions_tenant_uq.
 */
export async function readTenantPlan(
  tx: Pick<TxHandle, "query">,
  tenantId: string,
): Promise<Pick<EntitlementInputs, "planCode" | "status" | "trialEndsAt">> {
  const r = await tx.query<{
    code: string;
    status: SubscriptionStatus;
    trial_ends_at: Date | null;
  }>(
    `select p.code, s.status, s.trial_ends_at
       from billing.subscriptions s join billing.plans p on p.id = s.plan_id
      where s.tenant_id = $1`,
    [tenantId],
  );
  const row = r.rows[0];
  // No row is an implicit trial, as in `load`.
  return {
    planCode: row?.code ?? TRIAL_CODE,
    status: row?.status ?? "trialing",
    trialEndsAt: row?.trial_ends_at?.toISOString() ?? null,
  };
}

/**
 * Codes of platform plans that enable `key` and, given `above`, allow more than that (or unlimited). Refusal path only.
 * Platform rows are readable under any tenant context (platform_rows_read); plan_features has no key index, but the
 * table is a few dozen rows, so the scan is cheaper than an index lookup.
 */
export async function plansWith(
  pool: pg.Pool,
  tenantId: string,
  key: string,
  above?: number,
): Promise<string[]> {
  const { rows } = await withTenantTx(pool, { tenantId, requestId: "plans-with" }, (tx) =>
    tx.query<{ code: string }>(
      `select p.code from billing.plans p join billing.plan_features f on f.plan_id = p.id
      where p.tenant_id is null and f.key = $1 and f.enabled
        and ($2::int is null or f.unlimited or f.limit_value > $2::int)
      order by p.created_at, p.code`,
      [key, above ?? null],
    ),
  );
  return rows.map((r) => r.code);
}

/**
 * Per-tenant cache of entitlement inputs with a version and a short TTL backstop. `invalidate` is called by the
 * `billing.entitlements.changed` consumer; an entry newer than the event's version survives a stale event.
 * Single-flight: concurrent misses for one tenant share one load.
 *
 * shortcut: in-process Map. The invalidating event is consumed in apps/workers, so the API only converges via the TTL
 * today; move to Redis (key `ent:{tenantId}`) or consume the event in the API when billing mutations ship.
 */
export function createEntitlementStore(opts: {
  pool: pg.Pool;
  clock: { now(): number };
  ttlMs?: number;
}): EntitlementStore {
  const ttlMs = opts.ttlMs ?? 5_000;
  const cache = new Map<string, { at: number; inputs: EntitlementInputs }>();
  const inflight = new Map<string, Promise<EntitlementInputs>>();

  const inputsFor = async (tenantId: string): Promise<EntitlementInputs> => {
    const hit = cache.get(tenantId);
    if (hit !== undefined && opts.clock.now() - hit.at < ttlMs) return hit.inputs;
    let p = inflight.get(tenantId);
    if (p === undefined) {
      p = load(opts.pool, tenantId)
        .then((inputs) => {
          cache.set(tenantId, { at: opts.clock.now(), inputs });
          return inputs;
        })
        .finally(() => inflight.delete(tenantId));
      inflight.set(tenantId, p);
    }
    return p;
  };
  const resolve = (i: EntitlementInputs): ResolvedEntitlements =>
    resolveEntitlements({
      planFeatures: i.planFeatures,
      grants: i.grants,
      status: i.status,
      now: opts.clock.now(),
    });

  return {
    async isEnabled(tenantId, key) {
      return resolve(await inputsFor(tenantId)).features.get(key)?.enabled === true;
    },
    async checkQuota(tenantId, key) {
      const inputs = await inputsFor(tenantId);
      if (inputs.planCode === PAYG_CODE) return; // pay-as-you-go is billed per unit, never stopped by quota
      const limit = resolve(inputs).features.get(key)?.limit;
      if (typeof limit !== "number") return; // unlimited, PAYG (no limit row) or not metered
      const period = currentPeriod(opts.clock.now());
      const used = await withTenantTx(
        opts.pool,
        { tenantId, requestId: "quota" },
        async (tx) => (await readUsage(tx, tenantId, period)).get(key) ?? 0,
      );
      if (used >= limit) {
        throw new DomainError(
          "LIMIT_REACHED",
          `Plan limit reached for "${key}" (${String(limit)} per month)`,
          {
            details: {
              entitlement: { key, limit, plans: await plansWith(opts.pool, tenantId, key, limit) },
            },
          },
        );
      }
    },
    async usage(tenantId) {
      const { resolved } = await this.summary(tenantId);
      const period = currentPeriod(opts.clock.now());
      const used = await withTenantTx(opts.pool, { tenantId, requestId: "usage" }, (tx) =>
        readUsage(tx, tenantId, period),
      );
      return {
        period,
        items: USAGE_KEYS.map((key) => {
          const limit = resolved.features.get(key)?.limit;
          return { key, used: used.get(key) ?? 0, limit: typeof limit === "number" ? limit : null };
        }),
      };
    },
    async limit(tenantId, key) {
      const r = resolve(await inputsFor(tenantId));
      // Grace freezes growth: a cap of 0 refuses every create at the shared requireWithinLimit check.
      if (r.state === "growth_frozen") return 0;
      const f = r.features.get(key);
      if (f?.enabled !== true) return 0;
      return typeof f.limit === "number" ? f.limit : null;
    },
    plansWith: (tenantId, key, above) => plansWith(opts.pool, tenantId, key, above),
    async suspended(tenantId) {
      return resolve(await inputsFor(tenantId)).state === "suspended";
    },
    async summary(tenantId) {
      const inputs = await inputsFor(tenantId);
      return { inputs, resolved: resolve(inputs) };
    },
    invalidate(tenantId, version) {
      const hit = cache.get(tenantId);
      if (hit !== undefined && (version === undefined || hit.inputs.version < version)) {
        cache.delete(tenantId);
      }
    },
  };
}
