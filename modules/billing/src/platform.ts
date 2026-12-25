import {
  CreateGrantBody,
  EditPlanBody,
  EndGrantBody,
  ExtendTrialBody,
  MAX_TRIAL_DAYS,
  MoveToPaygBody,
  PAYG_PRICE_KEYS,
  ScheduleDowngradeBody,
  SetPaygEligibleBody,
  SetSettingsBody,
  SetSubscriptionStateBody,
  SetPaygPricesBody,
} from "@wise-biz/contracts";
import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";
import { withPlatformTx } from "@wise-biz/db/platform";
import { FEATURE_KEYS } from "@wise-biz/entitlements";
import { DomainError } from "@wise-biz/errors";
import { requireUser, runCommand } from "@wise-biz/module-kit";
import { PLATFORM_ADMIN_ROLE } from "@wise-biz/policy";

import { subscriptionEvents } from "./events.ts";
import { applyTransition, readSettings } from "./lifecycle.ts";

import type { EntitlementStore } from "./entitlement-store.ts";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type { SubscriptionStatus } from "@wise-biz/entitlements";
import type { AppEnv, CommandContext, ModuleDeps } from "@wise-biz/module-kit";
import type { Context, MiddlewareHandler } from "hono";
import type pg from "pg";

interface FeatureRow {
  key: string;
  enabled: boolean;
  limit_value: number | null;
  unlimited: boolean;
}

const camel = (k: string): string => k.replace(/_([a-z])/g, (_m, ch: string) => ch.toUpperCase());
const BASE = "/v1/platform/billing";
const FEATURES = new Set<string>(FEATURE_KEYS);

// Defence in depth: apps/api's platformGuard already covers /v1/platform/*, but a module must not rely on mount order.
export const staffOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const auth = c.get("auth");
  if (auth.kind !== "user" || !auth.roles.includes(PLATFORM_ADMIN_ROLE))
    throw new DomainError("NOT_FOUND", "Not found");
  await next();
};

/** Every platform write publishes the same pair: `subscription.changed` (cause platform) and `entitlements.changed`. */
function changed(
  ctx: Pick<CommandContext, "now" | "ids" | "requestId" | "userId">,
  tenantId: string,
  version: number,
): OutboxEvent[] {
  return subscriptionEvents(
    {
      tenantId,
      now: ctx.now,
      ids: ctx.ids,
      requestId: ctx.requestId,
      actor: { type: "user", id: ctx.userId },
    },
    { from: null, to: null, cause: "platform", version },
  );
}

/** The target tenant's subscription (the tenant must have one, or it is unknown to billing: 404). */
async function subscriptionOf(tx: TxHandle, tenantId: string) {
  const r = await tx.query<{ entitlements_version: number }>(
    "select entitlements_version from billing.subscriptions where tenant_id = $1",
    [tenantId],
  );
  if (r.rows[0] === undefined) throw new DomainError("NOT_FOUND", "Tenant has no subscription");
  return r.rows[0].entitlements_version;
}

async function versionOf(tx: TxHandle, tenantId: string): Promise<number> {
  const r = await tx.query<{ v: number }>(
    "select entitlements_version as v from billing.subscriptions where tenant_id = $1",
    [tenantId],
  );
  return r.rows[0]?.v ?? 1;
}

export interface PlatformOptions {
  /** wb_platform pool: the only role the platform-mode policies apply to (ADR 0051). */
  readonly platformPool?: pg.Pool | undefined;
}

/** Plan edits, grants and trial extension for platform staff. Cache invalidation happens after each commit. */
export function mountPlatformRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  store: EntitlementStore,
  opts: PlatformOptions,
): void {
  app.use(`${BASE}/*`, staffOnly);
  const actor = (c: Context<AppEnv>) => requireUser(c).userId;
  // Fails closed: these transactions never fall back to the wb_app pool.
  const platformPool = () => {
    if (opts.platformPool === undefined) throw new DomainError("INTERNAL", "no platform database");
    return opts.platformPool;
  };

  app.get(`${BASE}/plans`, async (c) => {
    const rows = await withPlatformTx(
      platformPool(),
      { reason: "list plans", requestId: c.get("requestId"), actorId: actor(c) },
      async (tx) => {
        const plans = await tx.query<{
          id: string;
          code: string;
          name: string;
          billing_mode: string;
        }>(
          "select id, code, name, billing_mode from billing.plans where tenant_id is null order by code",
        );
        const feats = await tx.query<FeatureRow & { plan_id: string }>(
          "select plan_id, key, enabled, limit_value, unlimited from billing.plan_features where tenant_id is null order by key",
        );
        const prices = await tx.query<{ plan_id: string; currency: string; amount_minor: string }>(
          "select plan_id, currency, amount_minor from billing.plan_prices where tenant_id is null order by currency",
        );
        return { plans: plans.rows, feats: feats.rows, prices: prices.rows };
      },
    );
    return c.json({
      items: rows.plans.map((p) => ({
        code: p.code,
        name: p.name,
        billingMode: p.billing_mode,
        features: rows.feats
          .filter((f) => f.plan_id === p.id)
          .map((f) => ({
            key: f.key,
            enabled: f.enabled,
            ...(f.unlimited
              ? { unlimited: true }
              : f.limit_value === null
                ? {}
                : { limit: f.limit_value }),
          })),
        prices: rows.prices
          .filter((x) => x.plan_id === p.id)
          .map((x) => ({ currency: x.currency, amountMinor: Number(x.amount_minor) })),
      })),
    });
  });

  app.put(`${BASE}/plans/:code`, async (c) => {
    const parsed = EditPlanBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      throw new DomainError("VALIDATION_FAILED", "invalid request", {
        fieldErrors: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    const body = parsed.data;
    const keys = body.features.map((f) => f.key);
    if (new Set(keys).size !== keys.length || keys.some((k) => !FEATURES.has(k)))
      throw new DomainError("VALIDATION_FAILED", "unknown or duplicate feature key");
    if (new Set(body.prices.map((p) => p.currency)).size !== body.prices.length)
      throw new DomainError("VALIDATION_FAILED", "duplicate price currency");
    const code = c.req.param("code");
    const userId = actor(c);
    const requestId = c.get("requestId");

    const affected = await withPlatformTx(
      platformPool(),
      { reason: body.reason, requestId, actorId: userId },
      async (tx) => {
        const plan = await tx.query<{ id: string }>(
          "select id from billing.plans where tenant_id is null and code = $1",
          [code],
        );
        const planId = plan.rows[0]?.id;
        if (planId === undefined) throw new DomainError("NOT_FOUND", "Plan not found");
        const before = await tx.query<FeatureRow>(
          "select key, enabled, limit_value, unlimited from billing.plan_features where plan_id = $1 order by key",
          [planId],
        );
        await tx.query("delete from billing.plan_features where plan_id = $1", [planId]);
        await tx.query("delete from billing.plan_prices where plan_id = $1", [planId]);
        if (body.features.length > 0)
          await tx.query(
            `insert into billing.plan_features (tenant_id, plan_id, key, enabled, limit_value, unlimited)
             select null, $1, k, e, l, u from unnest($2::text[], $3::boolean[], $4::int[], $5::boolean[]) as t(k, e, l, u)`,
            [
              planId,
              keys,
              body.features.map((f) => f.enabled),
              body.features.map((f) => f.limit ?? null),
              body.features.map((f) => f.unlimited === true),
            ],
          );
        if (body.prices.length > 0)
          await tx.query(
            `insert into billing.plan_prices (tenant_id, plan_id, currency, amount_minor)
             select null, $1, c, a from unnest($2::text[], $3::bigint[]) as t(c, a)`,
            [planId, body.prices.map((p) => p.currency), body.prices.map((p) => p.amountMinor)],
          );
        // Index: subscriptions_plan_only_idx (plan_id). Platform policy only matches while no tenant is set.
        const subs = await tx.query<{ tenant_id: string }>(
          "select tenant_id from billing.subscriptions where plan_id = $1 order by tenant_id",
          [planId],
        );
        const ctx = { ids: deps.ids, now: new Date(deps.clock.now()), requestId, userId };
        const done: string[] = [];
        for (const { tenant_id: tenantId } of subs.rows) {
          // Switch scope to the tenant: its version bump, audit row and event are tenant rows under RLS.
          await tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
          const v = await tx.query<{ v: number }>(
            `update billing.subscriptions set entitlements_version = entitlements_version + 1, updated_at = now()
             where tenant_id = $1 returning entitlements_version as v`,
            [tenantId],
          );
          await appendAudit(tx, [
            {
              actorType: "user",
              actorId: userId,
              action: "billing.plan.edited",
              entity: "billing.plan",
              entityId: planId,
              before: { code, features: before.rows },
              after: { code, features: body.features, prices: body.prices },
              reason: body.reason,
              requestId,
            },
          ]);
          await appendOutbox(tx, changed(ctx, tenantId, v.rows[0]?.v ?? 1));
          done.push(tenantId);
        }
        return done;
      },
    );
    for (const t of affected) store.invalidate(t);
    return c.json({ code, affectedTenants: affected.length });
  });

  app.get(`${BASE}/tenants/:tenantId`, async (c) => {
    const tenantId = c.req.param("tenantId");
    const s = await store.summary(tenantId);
    const grants = await withTenantTx(
      deps.pool,
      { tenantId, userId: actor(c), requestId: c.get("requestId") },
      (tx) =>
        tx.query<{
          id: string;
          key: string;
          enabled: boolean;
          limit_value: number | null;
          unlimited: boolean;
          source: string;
          reason: string;
          starts_at: Date;
          ends_at: Date | null;
        }>(
          `select id, key, enabled, limit_value, unlimited, source, reason, starts_at, ends_at
           from billing.entitlement_grants where tenant_id = $1 order by created_at desc, id desc limit 200`,
          [tenantId],
        ),
    );
    return c.json({
      planCode: s.inputs.planCode,
      status: s.inputs.status,
      trialEndsAt: s.inputs.trialEndsAt,
      grants: grants.rows.map((g) => ({
        id: g.id,
        key: g.key,
        enabled: g.enabled,
        limit: g.limit_value,
        unlimited: g.unlimited,
        source: g.source,
        reason: g.reason,
        startsAt: g.starts_at.toISOString(),
        endsAt: g.ends_at === null ? null : g.ends_at.toISOString(),
      })),
    });
  });

  /** Run a tenant-scoped command, then drop that tenant's cached entitlements (post-commit, so the next read sees it). */
  const afterCommit = async (c: Context<AppEnv>, res: Response): Promise<Response> => {
    const raw: unknown = await c.req.json().catch(() => null);
    const t = (raw as { tenantId?: unknown } | null)?.tenantId;
    if (res.ok && typeof t === "string") store.invalidate(t);
    return res;
  };

  app.post(`${BASE}/grants`, async (c) => {
    const res = await runCommand(c, deps, {
      bootstrapTenantId: (i) => i.tenantId,
      allowSuspended: true,
      input: CreateGrantBody,
      handler: async (tx, b, ctx) => {
        if (!FEATURES.has(b.key)) throw new DomainError("VALIDATION_FAILED", "unknown feature key");
        await subscriptionOf(tx, b.tenantId);
        const startsAt = b.startsAt === undefined ? ctx.now : new Date(b.startsAt);
        const endsAt = b.endsAt == null ? null : new Date(b.endsAt);
        if (endsAt !== null && endsAt <= startsAt)
          throw new DomainError("VALIDATION_FAILED", "endsAt must be after startsAt");
        const id = ctx.ids.uuidv7();
        await tx.query(
          `insert into billing.entitlement_grants
             (tenant_id, id, key, enabled, limit_value, unlimited, source, reason, starts_at, ends_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            b.tenantId,
            id,
            b.key,
            b.enabled,
            b.limit ?? null,
            b.unlimited === true,
            b.source,
            b.reason,
            startsAt,
            endsAt,
          ],
        );
        const version = await versionOf(tx, b.tenantId);
        return {
          status: 201,
          body: { id, version },
          audit: [
            {
              action: "billing.grant.created",
              entity: "billing.entitlement_grant",
              entityId: id,
              after: {
                key: b.key,
                enabled: b.enabled,
                limit: b.limit ?? null,
                unlimited: b.unlimited === true,
                source: b.source,
                startsAt,
                endsAt,
              },
              reason: b.reason,
            },
          ],
          events: changed(ctx, b.tenantId, version),
        };
      },
    });
    return afterCommit(c, res);
  });

  app.post(`${BASE}/grants/end`, async (c) => {
    const res = await runCommand(c, deps, {
      bootstrapTenantId: (i) => i.tenantId,
      allowSuspended: true,
      input: EndGrantBody,
      handler: async (tx, b, ctx) => {
        await subscriptionOf(tx, b.tenantId);
        // A grant that has not started yet cannot end before its start (window check): it ends 1 ms after, so never applies.
        const r = await tx.query<{ ends_at: Date }>(
          `update billing.entitlement_grants
             set ends_at = case when starts_at < $3::timestamptz then $3::timestamptz else starts_at + interval '1 millisecond' end
           where tenant_id = $1 and id = $2 and (ends_at is null or ends_at > $3::timestamptz)
           returning ends_at`,
          [b.tenantId, b.grantId, ctx.now],
        );
        if (r.rows[0] === undefined)
          throw new DomainError("NOT_FOUND", "No active grant with that id");
        const version = await versionOf(tx, b.tenantId);
        return {
          status: 200,
          body: { id: b.grantId, endsAt: r.rows[0].ends_at.toISOString(), version },
          audit: [
            {
              action: "billing.grant.ended",
              entity: "billing.entitlement_grant",
              entityId: b.grantId,
              after: { endsAt: r.rows[0].ends_at },
              reason: b.reason,
            },
          ],
          events: changed(ctx, b.tenantId, version),
        };
      },
    });
    return afterCommit(c, res);
  });

  app.post(`${BASE}/trial/extend`, async (c) => {
    const res = await runCommand(c, deps, {
      bootstrapTenantId: (i) => i.tenantId,
      allowSuspended: true,
      input: ExtendTrialBody,
      handler: async (tx, b, ctx) => {
        await subscriptionOf(tx, b.tenantId);
        // One conditional UPDATE enforces the cap: total trial = created_at (the trial start) to the new end, <= 30 days.
        // Index: subscriptions_tenant_uq. The trigger does not bump on trial_ends_at, so the version is bumped here.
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
        return {
          status: 200,
          body: { trialEndsAt: row.after.toISOString(), version: row.version },
          audit: [
            {
              action: "billing.trial.extended",
              entity: "billing.subscription",
              entityId: b.tenantId,
              before: { trialEndsAt: row.before },
              after: { trialEndsAt: row.after, days: b.days },
              reason: b.reason,
            },
          ],
          events: changed(ctx, b.tenantId, row.version),
        };
      },
    });
    return afterCommit(c, res);
  });

  // Pay-as-you-go (ADR 0038). Eligibility is a platform-set flag; the move is refused unless it is set.
  app.post(`${BASE}/payg/eligibility`, async (c) => {
    const res = await runCommand(c, deps, {
      bootstrapTenantId: (i) => i.tenantId,
      allowSuspended: true,
      input: SetPaygEligibleBody,
      handler: async (tx, b) => {
        // Index: subscriptions_tenant_uq.
        const r = await tx.query<{ before: boolean }>(
          `update billing.subscriptions s set payg_eligible = $2, updated_at = now()
             from (select payg_eligible as before from billing.subscriptions where tenant_id = $1) o
            where s.tenant_id = $1 returning o.before`,
          [b.tenantId, b.eligible],
        );
        if (r.rows[0] === undefined)
          throw new DomainError("NOT_FOUND", "Tenant has no subscription");
        return {
          status: 200,
          body: { tenantId: b.tenantId, eligible: b.eligible },
          audit: [
            {
              action: "billing.payg.eligibility_set",
              entity: "billing.subscription",
              entityId: b.tenantId,
              before: { eligible: r.rows[0].before },
              after: { eligible: b.eligible },
              reason: b.reason,
            },
          ],
          noEvents: true,
        };
      },
    });
    return afterCommit(c, res);
  });

  // Unit prices of the pay-as-you-go plan: a full upsert per currency (idempotent). Audited per pay-as-you-go tenant,
  // like plan edits (the audit log is tenant-scoped).
  app.put(`${BASE}/payg/prices`, async (c) => {
    const parsed = SetPaygPricesBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      throw new DomainError("VALIDATION_FAILED", "invalid request", {
        fieldErrors: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    const body = parsed.data;
    const userId = actor(c);
    const requestId = c.get("requestId");
    const rows = PAYG_PRICE_KEYS.map((k) => [k, body.prices[k]] as const);
    const affected = await withPlatformTx(
      platformPool(),
      { reason: body.reason, requestId, actorId: userId },
      async (tx) => {
        const plan = await tx.query<{ id: string }>(
          "select id from billing.plans where tenant_id is null and code = 'payg'",
        );
        const planId = plan.rows[0]?.id;
        if (planId === undefined) throw new DomainError("NOT_FOUND", "Plan not found");
        await tx.query(
          `insert into billing.plan_unit_prices (tenant_id, plan_id, currency, key, amount_minor)
           select null, $1, $2, k, a from unnest($3::text[], $4::bigint[]) as t(k, a)
           on conflict (plan_id, currency, key) do update set amount_minor = excluded.amount_minor`,
          [planId, body.currency, rows.map((r) => r[0]), rows.map((r) => r[1])],
        );
        // Index: subscriptions_plan_only_idx (plan_id).
        const subs = await tx.query<{ tenant_id: string }>(
          "select tenant_id from billing.subscriptions where plan_id = $1 order by tenant_id",
          [planId],
        );
        for (const { tenant_id: tenantId } of subs.rows) {
          await tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
          await appendAudit(tx, [
            {
              actorType: "user",
              actorId: userId,
              action: "billing.payg.prices_set",
              entity: "billing.plan",
              entityId: planId,
              after: { currency: body.currency, prices: body.prices },
              reason: body.reason,
              requestId,
            },
          ]);
        }
        return subs.rows.length;
      },
    );
    return c.json({ currency: body.currency, prices: body.prices, auditedTenants: affected });
  });

  app.post(`${BASE}/payg/move`, async (c) => {
    const res = await runCommand(c, deps, {
      bootstrapTenantId: (i) => i.tenantId,
      allowSuspended: true,
      input: MoveToPaygBody,
      handler: async (tx, b, ctx) => {
        // Index: subscriptions_tenant_uq; plans_code_uq. FOR UPDATE: a concurrent eligibility change waits.
        const cur = await tx.query<{ plan_code: string; eligible: boolean; status: string }>(
          `select p.code as plan_code, s.payg_eligible as eligible, s.status
             from billing.subscriptions s join billing.plans p on p.id = s.plan_id
            where s.tenant_id = $1 for update of s`,
          [b.tenantId],
        );
        const row = cur.rows[0];
        if (row === undefined) throw new DomainError("NOT_FOUND", "Tenant has no subscription");
        if (!row.eligible)
          throw new DomainError("CONFLICT", "Tenant is not pay-as-you-go eligible");
        if (row.plan_code === "payg")
          throw new DomainError("CONFLICT", "Tenant is already pay-as-you-go");
        if (row.status === "canceled")
          throw new DomainError("CONFLICT", "Subscription is canceled");
        // Index: plan_unit_prices_pkey. No tenant is billed at an unpriced rate.
        const priced = await tx.query<{ n: string }>(
          `select count(*) as n from billing.plan_unit_prices u join billing.plans p on p.id = u.plan_id
            where p.code = 'payg' and p.tenant_id is null and u.currency = $1 and u.key = any($2::text[])`,
          [b.currency, [...PAYG_PRICE_KEYS]],
        );
        if (Number(priced.rows[0]?.n) !== PAYG_PRICE_KEYS.length)
          throw new DomainError(
            "CONFLICT",
            "Pay-as-you-go has no complete price set in that currency",
          );
        // A trial ends by moving: the tenant is billed per unit from now.
        const u = await tx.query<{ version: number }>(
          `update billing.subscriptions
              set plan_id = (select id from billing.plans where code = 'payg' and tenant_id is null),
                  billing_currency = $2, trial_ends_at = null, updated_at = now(),
                  status = case when status = 'trialing' then 'active' else status end,
                  status_since = case when status = 'trialing' then now() else status_since end
            where tenant_id = $1 returning entitlements_version as version`,
          [b.tenantId, b.currency],
        );
        return {
          status: 200,
          body: { tenantId: b.tenantId, planCode: "payg", currency: b.currency },
          audit: [
            {
              action: "billing.payg.moved",
              entity: "billing.subscription",
              entityId: b.tenantId,
              before: { planCode: row.plan_code },
              after: { planCode: "payg", currency: b.currency },
              reason: b.reason,
            },
          ],
          events: changed(ctx, b.tenantId, u.rows[0]?.version ?? 1),
        };
      },
    });
    return afterCommit(c, res);
  });

  // Schedules a plan change at the end of the current period; the worker applies it (downgrade.ts). The effective time is
  // copied now so a later period roll cannot move it. A tenant with no period end (a trial) has nothing to wait for: CONFLICT.
  app.post(`${BASE}/downgrade`, async (c) => {
    const res = await runCommand(c, deps, {
      bootstrapTenantId: (i) => i.tenantId,
      input: ScheduleDowngradeBody,
      handler: async (tx, b) => {
        // Index: plans_code_uq / subscriptions_tenant_uq.
        const plan = await tx.query<{ id: string }>(
          "select id from billing.plans where code = $1 and tenant_id is null",
          [b.planCode],
        );
        const planId = plan.rows[0]?.id;
        if (planId === undefined) throw new DomainError("VALIDATION_FAILED", "unknown plan code");
        const r = await tx.query<{ effective: Date | null; plan_id: string }>(
          `update billing.subscriptions
              set pending_plan_id = $2, pending_effective_at = current_period_end, updated_at = now()
            where tenant_id = $1 and current_period_end is not null and plan_id <> $2
            returning pending_effective_at as effective, plan_id`,
          [b.tenantId, planId],
        );
        const row = r.rows[0];
        if (row?.effective == null) {
          await subscriptionOf(tx, b.tenantId);
          throw new DomainError("CONFLICT", "No billing period to end, or already on that plan");
        }
        return {
          status: 200,
          body: { planCode: b.planCode, effectiveAt: row.effective.toISOString() },
          audit: [
            {
              action: "billing.downgrade.scheduled",
              entity: "billing.subscription",
              entityId: b.tenantId,
              before: { planId: row.plan_id },
              after: { pendingPlanCode: b.planCode, effectiveAt: row.effective },
              reason: b.reason,
            },
          ],
          noEvents: true,
        };
      },
    });
    return afterCommit(c, res);
  });

  // Manual suspend / reactivate (story 16): the lifecycle's transition path, so the same events and audit shape apply.
  // `allowSuspended` so a suspended tenant can be brought back. A by-hand suspension holds against payments.
  const setState = (path: string, to: "suspended" | "active") =>
    app.post(`${BASE}/subscription/${path}`, async (c) => {
      const res = await runCommand(c, deps, {
        bootstrapTenantId: (i) => i.tenantId,
        allowSuspended: true,
        input: SetSubscriptionStateBody,
        handler: async (tx, b, ctx) => {
          // Index: subscriptions_tenant_uq.
          const r = await tx.query<{ id: string; status: SubscriptionStatus }>(
            "select id, status from billing.subscriptions where tenant_id = $1 for update",
            [b.tenantId],
          );
          const row = r.rows[0];
          if (row === undefined) throw new DomainError("NOT_FOUND", "Tenant has no subscription");
          const ok =
            to === "suspended"
              ? row.status !== "suspended" && row.status !== "canceled"
              : ["past_due", "grace", "suspended"].includes(row.status);
          if (!ok)
            throw new DomainError("CONFLICT", `Cannot move a ${row.status} subscription to ${to}`);
          // Reactivation forgives what is outstanding: clear the due date so the job does not flip it back at once.
          if (to === "active")
            await tx.query(
              "update billing.subscriptions set payment_due_at = null where tenant_id = $1",
              [b.tenantId],
            );
          const t = await applyTransition(
            tx,
            {
              tenantId: b.tenantId,
              now: ctx.now,
              ids: ctx.ids,
              requestId: ctx.requestId,
              actor: { type: "user", id: ctx.userId },
            },
            {
              row,
              to,
              nextStepAt: null,
              cause: "manual",
              hold: to === "suspended",
              reason: b.reason,
            },
          );
          return {
            status: 200,
            body: { tenantId: b.tenantId, status: to },
            audit: [t.audit],
            events: t.events,
          };
        },
      });
      return afterCommit(c, res);
    });
  setState("suspend", "suspended");
  setState("reactivate", "active");

  // Platform settings (story 12): VAT rate and lifecycle timings. Rows are global (tenant_id NULL); the audit log is
  // tenant-scoped, so each tenant with a subscription gets the row, as plan edits do.
  app.put(`${BASE}/settings`, async (c) => {
    const parsed = SetSettingsBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      throw new DomainError("VALIDATION_FAILED", "invalid request", {
        fieldErrors: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    const { reason, ...rest } = parsed.data;
    const changes = Object.entries(rest).filter((e): e is [string, number] => e[1] !== undefined);
    const userId = actor(c);
    const requestId = c.get("requestId");
    await withPlatformTx(platformPool(), { reason, requestId, actorId: userId }, async (tx) => {
      const before = await readSettings(tx);
      const cur = { ...before, ...Object.fromEntries(changes.map(([k, v]) => [camel(k), v])) };
      if (cur.suspensionNoticeDays > cur.graceDays)
        throw new DomainError(
          "VALIDATION_FAILED",
          "suspension_notice_days cannot exceed grace_days",
        );
      if (cur.grantNoticeFinalDays > cur.grantNoticeFirstDays)
        throw new DomainError(
          "VALIDATION_FAILED",
          "grant_notice_final_days cannot exceed grant_notice_first_days",
        );
      // Primary key (key). Only known keys are updated (the schema is strict), and each must already exist.
      const u = await tx.query(
        `update billing.settings s set value = t.v
           from unnest($1::text[], $2::int[]) as t(k, v) where s.key = t.k and s.tenant_id is null`,
        [changes.map(([k]) => k), changes.map(([, v]) => v)],
      );
      if (u.rowCount !== changes.length)
        throw new DomainError("INTERNAL", "unknown platform setting");
      const subs = await tx.query<{ tenant_id: string }>(
        "select tenant_id from billing.subscriptions order by tenant_id",
      );
      for (const { tenant_id: tenantId } of subs.rows) {
        await tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
        await appendAudit(tx, [
          {
            actorType: "user",
            actorId: userId,
            action: "billing.settings.updated",
            entity: "billing.settings",
            entityId: tenantId,
            before: Object.fromEntries(
              changes.map(([k]) => [k, (before as unknown as Record<string, number>)[camel(k)]]),
            ),
            after: Object.fromEntries(changes),
            reason,
            requestId,
          },
        ]);
      }
    });
    return c.json({ updated: changes.map(([k]) => k) });
  });
}
