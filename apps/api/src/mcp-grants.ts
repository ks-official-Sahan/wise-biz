import { createRoute, z } from "@hono/zod-openapi";
import { defineEvent } from "@wise-biz/contracts";
import { appendAudit, appendOutbox, withTenantTx, withUserTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { uuidv7 } from "@wise-biz/ids";
import {
  listMcpGrants,
  listUserMcpGrants,
  listUserPlatformGrantIds,
  PLATFORM_CONSENT_REFERENCE,
  revokeMcpGrant,
  revokePlatformGrants,
} from "@wise-biz/module-identity";
import { PLATFORM_AUDIT_SCOPE } from "@wise-biz/module-infra";
import {
  asRouteResponse,
  permits,
  requireTenant,
  requireUser,
  runCommand,
} from "@wise-biz/module-kit";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AuditEntry, OutboxEvent } from "@wise-biz/db";
import type { RevokedMcpGrant } from "@wise-biz/module-identity";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { Context, MiddlewareHandler } from "hono";

const MAX_PAGE = 100;
const DEFAULT_PAGE = 50;

export const McpGrantRevokedV1 = defineEvent(
  "identity.mcp_grant.revoked",
  1,
  z.object({ tenantId: z.string(), grantId: z.string(), userId: z.string(), clientId: z.string() }),
);

const Grant = z
  .object({
    id: z.string(),
    clientName: z.string().nullable(),
    userName: z.string(),
    mine: z.boolean(),
    createdAt: z.string(),
    /** Newest token issued to the client (accurate to one access-token lifetime); null if unknown. */
    lastUsedAt: z.string().nullable(),
  })
  .meta({ id: "McpGrant" });
const GrantList = z
  .object({ grants: z.array(Grant), nextCursor: z.string().nullable() })
  .meta({ id: "McpGrantList" });
const Revoke = z.strictObject({ grantId: z.uuid() }).meta({ id: "McpGrantRevoke" });

/** The audit row and outbox event of one revoked grant, written in the transaction that deleted it. */
function revocation(
  grantId: string,
  revoked: RevokedMcpGrant,
  by: { tenantId: string; userId: string; requestId: string; now: Date; id: string },
): { audit: Pick<AuditEntry, "action" | "entity" | "entityId" | "before">; event: OutboxEvent } {
  const { tenantId, id } = by;
  return {
    audit: {
      action: McpGrantRevokedV1.type,
      entity: "identity.mcp_grant",
      entityId: grantId,
      before: revoked,
    },
    event: {
      id,
      topic: "identity",
      key: tenantId,
      type: McpGrantRevokedV1.type,
      version: McpGrantRevokedV1.version,
      payload: McpGrantRevokedV1.parse({
        id,
        type: McpGrantRevokedV1.type,
        version: McpGrantRevokedV1.version,
        source: "api/identity",
        tenantId,
        subject: grantId,
        time: by.now.toISOString(),
        correlationId: by.requestId,
        actor: { type: "user", id: by.userId },
        data: { tenantId, grantId, userId: revoked.userId, clientId: revoked.clientId },
      }),
    },
  };
}

interface ResetPools {
  pool: Parameters<typeof withTenantTx>[0];
  identityPool: Parameters<typeof listUserMcpGrants>[0] &
    Parameters<typeof revokePlatformGrants>[0];
}

/**
 * Platform grants (ADR 0055) belong to no business: the delete and its audit rows (platform audit scope, no event)
 * commit together. The revoke function takes the consent reference from app.tenant_id, which is how wb_app reaches
 * these rows with no further privilege.
 */
async function revokeAllPlatformGrants(
  pools: ResetPools,
  userId: string,
  requestId: string,
): Promise<void> {
  const grantIds = await listUserPlatformGrantIds(pools.identityPool, userId);
  if (grantIds.length > 0) {
    await withUserTx(pools.pool, { userId, requestId }, async (tx) => {
      const scope = (value: string) =>
        tx.query("select set_config('app.tenant_id', $1, true)", [value]);
      await scope(PLATFORM_CONSENT_REFERENCE);
      const audit: AuditEntry[] = [];
      for (const grantId of grantIds) {
        const revoked = await revokeMcpGrant(tx, { grantId, ownerId: userId });
        if (revoked === null) continue;
        audit.push({
          actorType: "user",
          actorId: userId,
          action: "identity.platform_grant.revoked",
          entity: "identity.platform_grant",
          entityId: grantId,
          before: revoked,
          requestId,
        });
      }
      await scope(PLATFORM_AUDIT_SCOPE);
      await appendAudit(tx, audit);
    });
  }
  // Tokens with no consent left.
  await revokePlatformGrants(pools.identityPool, userId);
}

/**
 * Password reset: disconnects every client the user had connected, in each of their businesses, so a client set up by
 * whoever held the old password loses access. One transaction per business, each with its audit rows and events.
 */
export async function revokeAllMcpGrants(pools: ResetPools, userId: string): Promise<void> {
  const requestId = uuidv7();
  const failures: unknown[] = [];
  // Every step runs even when another failed: the reset link is spent, so nothing runs this again.
  const attempt = async (step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (err) {
      failures.push(err);
    }
  };
  await attempt(() => revokeAllPlatformGrants(pools, userId, requestId));
  await attempt(async () => {
    const grants = await listUserMcpGrants(pools.identityPool, userId);
    for (const tenantId of new Set(grants.map((g) => g.tenantId))) {
      const grantIds = grants.filter((g) => g.tenantId === tenantId).map((g) => g.grantId);
      await attempt(() => revokeBusinessGrants(pools, { tenantId, userId, requestId }, grantIds));
    }
  });
  if (failures.length > 0) {
    throw new AggregateError(failures, "Disconnecting the user's MCP clients failed in part");
  }
}

async function revokeBusinessGrants(
  pools: ResetPools,
  ctx: { tenantId: string; userId: string; requestId: string },
  grantIds: readonly string[],
): Promise<void> {
  const { userId, requestId } = ctx;
  await withTenantTx(pools.pool, ctx, async (tx) => {
    for (const grantId of grantIds) {
      // Null: already gone with an earlier row of the same client.
      const revoked = await revokeMcpGrant(tx, { grantId, ownerId: userId });
      if (revoked === null) continue;
      const by = { ...ctx, now: new Date(), id: uuidv7() };
      const { audit, event } = revocation(grantId, revoked, by);
      await appendAudit(tx, [{ ...audit, actorType: "user", actorId: userId, requestId }]);
      await appendOutbox(tx, [event]);
    }
  });
}

/** Before validation: a caller with no business gets 401 or 404, never a 422 that confirms the route. */
const member: MiddlewareHandler<AppEnv> = async (c, next) => {
  requireTenant(c);
  await next();
};

const listRoute = createRoute({
  method: "get",
  path: "/v1/mcp-grants",
  tags: ["identity"],
  summary:
    "MCP clients connected to this business, newest first: your own, or everyone's with tenancy:manage",
  middleware: [member] as const,
  request: {
    query: z.object({
      limit: z.coerce.number().int().min(1).max(MAX_PAGE).optional(),
      after: z.uuid().optional(),
    }),
  },
  responses: {
    200: {
      description: "Connected clients",
      content: { "application/json": { schema: GrantList } },
    },
  },
});

const revokeRoute = createRoute({
  method: "post",
  path: "/v1/mcp-grants/revoke",
  tags: ["identity"],
  summary: "Disconnect a client: deletes its consent and refresh tokens (Idempotency-Key required)",
  middleware: [member] as const,
  request: { body: { required: true, content: { "application/json": { schema: Revoke } } } },
  responses: {
    200: {
      description: "Disconnected",
      content: { "application/json": { schema: z.object({ id: z.string() }) } },
    },
  },
});

/** Everyone manages their own connections; tenancy:manage covers the whole business. */
const ownerFilter = (c: Context<AppEnv>): string | null =>
  permits(c, "tenancy:manage") ? null : requireUser(c).userId;

/** Connected MCP clients (docs/adr/0049). Any member may use these, so there is no permission gate, only scoping. */
export function mountMcpGrants(app: OpenAPIHono<AppEnv>, deps: ModuleDeps): void {
  app.openapi(listRoute, async (c) => {
    const tenant = requireTenant(c);
    const q = c.req.valid("query");
    const limit = q.limit ?? DEFAULT_PAGE;
    const ownerId = ownerFilter(c);
    const rows = await withTenantTx(deps.pool, tenant, (tx) =>
      listMcpGrants(tx, { ownerId, limit: limit + 1, after: q.after }),
    );
    const page = rows.slice(0, limit);
    return c.json(
      {
        grants: page.map((g) => ({
          id: g.grantId,
          clientName: g.clientName,
          userName: g.userName,
          mine: g.userId === tenant.userId,
          createdAt: g.createdAt.toISOString(),
          lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
        })),
        nextCursor: rows.length > limit ? (page.at(-1)?.grantId ?? null) : null,
      },
      200,
    );
  });

  app.openapi(revokeRoute, async (c) => {
    const { tenantId } = requireTenant(c);
    const ownerId = ownerFilter(c);
    const res = await runCommand(c, deps, {
      // Not a new tenant: every member may disconnect their own client, so there is no permission to require. The
      // tenant is the session's membership-checked one, never input; the owner filter above is the authorization.
      // A suspended business gets 402 before this handler (suspendedGuard), like every other write.
      bootstrapTenantId: () => tenantId,
      input: Revoke,
      handler: async (tx, { grantId }, ctx) => {
        const revoked = await revokeMcpGrant(tx, { grantId, ownerId });
        if (revoked === null) throw new DomainError("NOT_FOUND", "Not found");
        const { audit, event } = revocation(grantId, revoked, {
          tenantId,
          userId: ctx.userId,
          requestId: ctx.requestId,
          now: ctx.now,
          id: ctx.ids.uuidv7(),
        });
        return { status: 200, body: { id: grantId }, audit: [audit], events: [event] };
      },
    });
    return asRouteResponse(res);
  });
}
