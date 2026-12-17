import { GrantExpiringV1 } from "@wise-biz/contracts";
import { appendAudit, appendOutbox, withTenantTx } from "@wise-biz/db";

import { billingEvent, entitlementsChanged } from "./events.ts";
import { SYSTEM_ACTOR, defaultLogger, readSettings } from "./settings.ts";

import type { EventEnv } from "./events.ts";
import type { LifecycleDeps } from "./settings.ts";

const BATCH = 200;
const REQUEST = "job-grant-expiry";

export interface GrantExpiryResult {
  readonly notices: number;
  readonly lapsed: number;
}

/**
 * Grant expiry step of the lifecycle job. Per tenant, in its own transaction: a grant ending within the lead time
 * (`grant_notice_days`) gets one `billing.grant.expiring` owner notice; a grant that has ended gets one
 * `billing.entitlements.changed` (the version is bumped here, because a grant simply running out changes no row) so
 * caches and device tokens refresh. `billing.grant_notices` (tenant_id, grant_id, kind) makes each once per grant.
 */
export async function runGrantExpiry(deps: LifecycleDeps): Promise<GrantExpiryResult> {
  const now = deps.now();
  const lead = (await readSettings(deps.pool)).grantNoticeDays;
  const due = await deps.pool.query<{ tenant_id: string }>(
    "select tenant_id from billing.due_grant_notices($1, $2, $3)",
    [now, lead, BATCH],
  );
  let notices = 0;
  let lapsed = 0;
  for (const { tenant_id: tenantId } of due.rows) {
    try {
      const r = await withTenantTx(
        deps.pool,
        { tenantId, userId: SYSTEM_ACTOR, requestId: REQUEST },
        async (tx) => {
          // Index: entitlement_grants_tenant_idx (tenant_id, key); notices via the (tenant_id, grant_id, kind) pkey.
          const g = await tx.query<{
            id: string;
            key: string;
            ends_at: Date;
            kind: "expiring" | "lapsed";
          }>(
            `select g.id, g.key, g.ends_at, case when g.ends_at <= $2 then 'lapsed' else 'expiring' end as kind
               from billing.entitlement_grants g
              where g.tenant_id = $1 and g.ends_at is not null
                and g.ends_at <= $2::timestamptz + make_interval(days => $3)
                and not exists (select 1 from billing.grant_notices n
                                 where n.tenant_id = g.tenant_id and n.grant_id = g.id
                                   and n.kind = case when g.ends_at <= $2 then 'lapsed' else 'expiring' end)
              order by g.ends_at, g.id`,
            [tenantId, now, lead],
          );
          if (g.rows.length === 0) return { n: 0, l: 0 };
          await tx.query(
            `insert into billing.grant_notices (tenant_id, grant_id, kind, sent_at)
             select $1, t.id, t.kind, $4 from unnest($2::uuid[], $3::text[]) as t(id, kind)
             on conflict do nothing`,
            [tenantId, g.rows.map((x) => x.id), g.rows.map((x) => x.kind), now],
          );
          const env: EventEnv = {
            tenantId,
            now,
            ids: deps.ids,
            requestId: REQUEST,
            actor: { type: "system", id: SYSTEM_ACTOR },
            source: "workers/billing",
          };
          const events = g.rows
            .filter((x) => x.kind === "expiring")
            .map((x) =>
              billingEvent(GrantExpiringV1, env, {
                tenantId,
                grantId: x.id,
                key: x.key,
                endsAt: x.ends_at.toISOString(),
              }),
            );
          const ended = g.rows.filter((x) => x.kind === "lapsed");
          if (ended.length > 0) {
            // Index: subscriptions_tenant_uq. No trigger fires for a lapse, so bump the version by hand.
            const u = await tx.query<{ entitlements_version: number }>(
              `update billing.subscriptions set entitlements_version = entitlements_version + 1, updated_at = now()
                where tenant_id = $1 returning entitlements_version`,
              [tenantId],
            );
            events.push(entitlementsChanged(env, u.rows[0]?.entitlements_version ?? 1));
          }
          await appendOutbox(tx, events);
          await appendAudit(tx, [
            {
              actorType: "system",
              actorId: SYSTEM_ACTOR,
              action: "billing.grant.expiry",
              entity: "billing.grant",
              entityId: g.rows[0]?.id ?? tenantId,
              after: { expiring: events.length - (ended.length > 0 ? 1 : 0), lapsed: ended.length },
              requestId: REQUEST,
            },
          ]);
          return { n: g.rows.length - ended.length, l: ended.length };
        },
      );
      notices += r.n;
      lapsed += r.l;
    } catch (err) {
      (deps.logger ?? defaultLogger).error(
        { tenant_id: tenantId, err: err instanceof Error ? err.message : String(err) },
        "grant expiry step failed; the next run retries it",
      );
    }
  }
  return { notices, lapsed };
}
