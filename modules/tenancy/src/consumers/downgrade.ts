import { BILLING_DOWNGRADE_ACTOR, SubscriptionDowngradedV1 } from "@wise-biz/contracts";
import { appendAudit, appendOutbox } from "@wise-biz/db";

import {
  TENANCY_TENANT_TOPIC,
  TenantBranchUpdatedV1,
  TenantMemberStatusChangedV1,
} from "../events.ts";

import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type pg from "pg";

export const DOWNGRADE_CONSUMER = "tenancy.downgrade";
const ACTOR = BILLING_DOWNGRADE_ACTOR;

/** Structural twin of @wise-biz/events ConsumerDefinition (see invite-email.ts). */
export interface DowngradeConsumer {
  readonly name: string;
  readonly events: readonly string[];
  readonly maxAttempts: number;
  readonly handle: (
    event: { readonly payload: unknown },
    ctx: { readonly client: pg.PoolClient },
  ) => Promise<void>;
}

export interface DowngradeDeps {
  readonly ids: { uuidv7(): string };
  readonly now: () => Date;
}

/**
 * A downgrade took effect: suspend the branches and memberships over the new `branches.max` / `users.max`. Never
 * deletes. Keeps the oldest first (created_at, id); owners are never suspended, so someone can always sign in to pick.
 * Counts match the limit checks (live branches; active members + pending invites). Idempotent: once within the
 * limit nothing is over, so a redelivery changes nothing. Runs in the consumer's tenant transaction.
 */
export function createDowngradeConsumer(deps: DowngradeDeps): DowngradeConsumer {
  return {
    name: DOWNGRADE_CONSUMER,
    events: [SubscriptionDowngradedV1.key],
    maxAttempts: 5,
    handle: async (event, ctx) => {
      const { tenantId, limits } = SubscriptionDowngradedV1.parse(event.payload).data;
      // appendAudit/appendOutbox only call `query`; the bus client carries the tenant settings of the consumer tx.
      const tx = ctx.client as unknown as TxHandle;
      if (limits.branches !== null) {
        // Index: branches_pkey (tenant_id, id) prefix scan; a tenant has a handful of branches.
        const r = await tx.query<{
          id: string;
          name: string;
          kind: string;
          timezone: string;
          currency: string;
          tax_region: string;
          cutoff: string;
          archived: boolean;
          status: "active" | "suspended";
        }>(
          `update tenancy.branches set status = 'suspended'
            where tenant_id = $1 and id in (
              select id from tenancy.branches
               where tenant_id = $1 and archived_at is null and status = 'active'
               order by created_at, id offset $2)
           returning id, name, kind, timezone, currency, tax_region,
             to_char(business_day_cutoff, 'HH24:MI') as cutoff, archived_at is not null as archived, status`,
          [tenantId, limits.branches],
        );
        await appendAudit(
          tx,
          r.rows.map((b) => ({
            actorType: "system" as const,
            actorId: ACTOR,
            action: "tenancy.branch.suspended",
            entity: "tenancy.branch",
            entityId: b.id,
            before: { status: "active" },
            after: { status: "suspended", reason: "plan_downgrade" },
            requestId: "job-tenancy-downgrade",
          })),
        );
        const events: OutboxEvent[] = r.rows.map((b) => {
          const id = deps.ids.uuidv7();
          return {
            id,
            topic: TENANCY_TENANT_TOPIC,
            key: tenantId,
            type: TenantBranchUpdatedV1.type,
            version: TenantBranchUpdatedV1.version,
            payload: TenantBranchUpdatedV1.parse({
              id,
              type: TenantBranchUpdatedV1.type,
              version: TenantBranchUpdatedV1.version,
              source: "workers/tenancy",
              tenantId,
              subject: `branch/${b.id}`,
              time: deps.now().toISOString(),
              correlationId: ACTOR,
              actor: { type: "system", id: ACTOR },
              data: {
                tenantId,
                branchId: b.id,
                name: b.name,
                kind: b.kind,
                timezone: b.timezone,
                currency: b.currency,
                taxRegion: b.tax_region,
                businessDayCutoff: b.cutoff,
                archived: b.archived,
                status: b.status,
              },
            }),
          };
        });
        await appendOutbox(tx, events);
      }
      if (limits.users !== null) {
        // Seats = active members + pending invites (countSeats). Owners sort first, so they are never in the excess.
        // Indexes: memberships_pkey prefix, membership_roles_tenant_role_idx, invites_tenant_email_pending_key.
        const r = await tx.query<{ id: string }>(
          `update tenancy.memberships set status = 'suspended'
            where tenant_id = $1 and id in (
              select m.id from tenancy.memberships m
               where m.tenant_id = $1 and m.status = 'active'
               order by exists (select 1 from tenancy.membership_roles mr
                                  join tenancy.roles r on r.tenant_id = mr.tenant_id and r.id = mr.role_id
                                 where mr.tenant_id = m.tenant_id and mr.membership_id = m.id and r.name = 'owner') desc,
                        m.created_at, m.id
               offset greatest($2::int - (select count(*) from tenancy.invites
                                           where tenant_id = $1 and accepted_at is null and revoked_at is null
                                             and expires_at > $3), 0))
           returning id`,
          [tenantId, limits.users, deps.now()],
        );
        await appendAudit(
          tx,
          r.rows.map((m) => ({
            actorType: "system" as const,
            actorId: ACTOR,
            action: "tenancy.member.suspended",
            entity: "tenancy.membership",
            entityId: m.id,
            before: { status: "active" },
            after: { status: "suspended", reason: "plan_downgrade" },
            requestId: "job-tenancy-downgrade",
          })),
        );
        const memberEvents: OutboxEvent[] = r.rows.map((m) => {
          const id = deps.ids.uuidv7();
          return {
            id,
            topic: TENANCY_TENANT_TOPIC,
            key: tenantId,
            type: TenantMemberStatusChangedV1.type,
            version: TenantMemberStatusChangedV1.version,
            payload: TenantMemberStatusChangedV1.parse({
              id,
              type: TenantMemberStatusChangedV1.type,
              version: TenantMemberStatusChangedV1.version,
              source: "workers/tenancy",
              tenantId,
              subject: `membership/${m.id}`,
              time: deps.now().toISOString(),
              correlationId: ACTOR,
              actor: { type: "system", id: ACTOR },
              data: { tenantId, membershipId: m.id, status: "suspended" },
            }),
          };
        });
        await appendOutbox(tx, memberEvents);
      }
    },
  };
}
