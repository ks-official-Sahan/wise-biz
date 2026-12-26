import { join } from "node:path";

import { withTenantTx, withUserTx } from "@wise-biz/db";
import { defineModule } from "@wise-biz/module-kit";

import { drizzleTenancyRepository } from "./adapters/db/tenancy-repository.ts";
import { mountRoutes } from "./adapters/http/routes.ts";
import { TENANCY_EVENTS } from "./events.ts";
import { TENANCY_PERMISSIONS } from "./permissions.ts";

import type { ActiveTenantSetter, Membership } from "./ports/tenancy-repository.ts";
import type { TxHandle } from "@wise-biz/db";
import type { WbModule } from "@wise-biz/module-kit";
import type { PolicyRow } from "@wise-biz/policy";
import type pg from "pg";

export { drizzleTenancyRepository } from "./adapters/db/tenancy-repository.ts";
export { permissionHolders } from "./holders.ts";
export { DEFAULT_ROLE_GRANTS, newBusiness } from "./domain/business.ts";
export {
  TENANCY_EVENTS,
  TENANCY_TENANT_TOPIC,
  TenantCreatedV1,
  TenantMemberInvitedV1,
} from "./events.ts";
export { TENANCY_PERMISSIONS } from "./permissions.ts";
export { updateMemberRolesCommand } from "./application/members.ts";
export { MemberRolesUpdateSchema } from "./schemas.ts";
export {
  createInviteEmailConsumer,
  INVITE_EMAIL_CONSUMER,
  inviteAcceptLink,
} from "./consumers/invite-email.ts";
export { createDowngradeConsumer } from "./consumers/downgrade.ts";
export type { InviteEmailConsumer, InviteEmailDeps } from "./consumers/invite-email.ts";
export { letterhead } from "./letterhead.ts";
export type { Letterhead } from "./letterhead.ts";
export { seedDemoTenant } from "./seed-demo.ts";
export type { DemoMember, SeedDemoInput } from "./seed-demo.ts";
export type { MailSender } from "./ports/mail.ts";
export { inviteToken, inviteTokenMatches } from "./invite-token.ts";
export type { ActiveTenantSetter, Membership } from "./ports/tenancy-repository.ts";

export interface TenancyModuleOptions {
  /** INVITE_SECRET (kernel env). Absent = invite acceptance refuses every token (fail closed). */
  readonly inviteSecret?: string | undefined;
}

/**
 * The tenancy module. `sessions` is the narrow port to the identity session store (injected by the API kernel:
 * identity <- tenancy, tenancy never imports identity).
 */
export function createTenancyModule(
  sessions: ActiveTenantSetter,
  options: TenancyModuleOptions = {},
): WbModule {
  return defineModule({
    name: "tenancy",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: TENANCY_PERMISSIONS,
    events: TENANCY_EVENTS,
    routes: (app, deps) => {
      mountRoutes(app, deps, sessions, drizzleTenancyRepository, {
        inviteSecret: options.inviteSecret,
      });
    },
  });
}

/** The tenant's opt-in to AI features (`tenancy.settings` key `ai.enabled`). Off unless stored as `true`. */
export function tenantAiEnabled(
  pool: pg.Pool,
  tenantId: string,
  requestId: string,
  repo = drizzleTenancyRepository,
): Promise<boolean> {
  return withTenantTx(
    pool,
    { tenantId, requestId },
    async (tx) => (await repo.getSetting(tx, tenantId, "ai.enabled")) === true,
  );
}

/** The business itself, for platform staff. Run in that tenant's scope. null = no such tenant. Index: tenants_pkey. */
export async function readTenant(
  tx: Pick<TxHandle, "query">,
  tenantId: string,
): Promise<{ name: string; status: string } | null> {
  const r = await tx.query<{ name: string; status: string }>(
    "select name, status from tenancy.tenants where tenant_id = $1",
    [tenantId],
  );
  return r.rows[0] ?? null;
}

/** What the API kernel needs from tenancy to resolve a request. */
export interface TenancyPorts {
  /** ONE query under the tenant's RLS scope. null = no active membership (fail closed). */
  loadMembership(userId: string, tenantId: string, requestId: string): Promise<Membership | null>;
  loadPolicyRows(tenantId: string, requestId: string): Promise<PolicyRow[]>;
  /** The reserved platform_admin role is a user-level row (tenancy.platform_admins, PK user_id; revoked rows are invisible). */
  isPlatformAdmin(userId: string, requestId: string): Promise<boolean>;
}

export function createTenancyPorts(pool: pg.Pool, repo = drizzleTenancyRepository): TenancyPorts {
  return {
    loadMembership: (userId, tenantId, requestId) =>
      withTenantTx(pool, { tenantId, userId, requestId }, (tx) =>
        repo.loadMembership(tx, userId, tenantId),
      ),
    isPlatformAdmin: (userId, requestId) =>
      withUserTx(pool, { userId, requestId }, async (tx) => {
        const res = await tx.query("select 1 from tenancy.platform_admins where user_id = $1", [
          userId,
        ]);
        return res.rowCount === 1;
      }),
    loadPolicyRows: (tenantId, requestId) =>
      withTenantTx(pool, { tenantId, requestId }, (tx) => repo.loadPolicyRows(tx, tenantId)),
  };
}
