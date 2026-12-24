import { createRoute, z } from "@hono/zod-openapi";
import { defineEvent } from "@wise-biz/contracts";
import { withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { listMcpGrants, revokeMcpGrant } from "@wise-biz/module-identity";
import {
  asRouteResponse,
  permits,
  requireTenant,
  requireUser,
  runCommand,
} from "@wise-biz/module-kit";

import type { OpenAPIHono } from "@hono/zod-openapi";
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
  })
  .meta({ id: "McpGrant" });
const GrantList = z
  .object({ grants: z.array(Grant), nextCursor: z.string().nullable() })
  .meta({ id: "McpGrantList" });
const Revoke = z.strictObject({ grantId: z.uuid() }).meta({ id: "McpGrantRevoke" });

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
        const id = ctx.ids.uuidv7();
        return {
          status: 200,
          body: { id: grantId },
          audit: [
            {
              action: McpGrantRevokedV1.type,
              entity: "identity.mcp_grant",
              entityId: grantId,
              before: revoked,
            },
          ],
          events: [
            {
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
                time: ctx.now.toISOString(),
                correlationId: ctx.requestId,
                actor: { type: "user", id: ctx.userId },
                data: { tenantId, grantId, userId: revoked.userId, clientId: revoked.clientId },
              }),
            },
          ],
        };
      },
    });
    return asRouteResponse(res);
  });
}
