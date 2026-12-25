import { createMcpProtectedRequestHandler } from "@better-auth/mcp";
import { isUuidv7, uuidv7 } from "@wise-biz/ids";
import { holds } from "@wise-biz/mcp-core";
import { LookupInput } from "@wise-biz/module-customers";
import { matrixFromRows } from "@wise-biz/policy";

import type { McpPrincipal } from "@wise-biz/mcp-core";
import type { createCustomerContactLookup } from "@wise-biz/module-customers";
import type { OAuthGrants } from "@wise-biz/module-identity";
import type { AppEnv, EntitlementPort } from "@wise-biz/module-kit";
import type { TenancyPorts } from "@wise-biz/module-tenancy";
import type { PermissionCatalog } from "@wise-biz/policy";
import type { Hono } from "hono";

/** Internal: outside /v1, so neither nginx nor the console proxy forwards it here. */
export const STORE_MCP_LOOKUP_PATH = "/internal/mcp/customer-lookup";

export interface StoreMcpLookupOptions {
  /** STORE_MCP_URL: the only audience accepted. */
  resource: string;
  issuer: string;
  jwksUrl: string;
  grants: OAuthGrants;
  memberships: Pick<TenancyPorts, "loadMembership" | "loadPolicyRows">;
  lookup: ReturnType<typeof createCustomerContactLookup>;
}

/**
 * customer_lookup for apps/mcp-store, which holds no customer key. The caller's MCP token is verified and its grant,
 * membership and permissions are read again here; every refusal is 404.
 */
export function mountStoreMcpLookup(
  app: Hono<AppEnv>,
  opts: StoreMcpLookupOptions & {
    catalog: PermissionCatalog;
    entitlements: Pick<EntitlementPort, "isEnabled">;
    now: () => number;
  },
): void {
  const notFound = () => new Response(null, { status: 404 });
  const guarded = createMcpProtectedRequestHandler(
    { issuer: opts.issuer, audience: opts.resource, jwksUrl: opts.jwksUrl },
    async (req, claims) => {
      const { sub: userId, azp: clientId, tenant_id: tenantId } = claims;
      if (!isUuidv7(userId) || !isUuidv7(tenantId) || typeof clientId !== "string") {
        return notFound();
      }
      const requestId = uuidv7();
      const [consented, membership, entitled, rows] = await Promise.all([
        opts.grants.isActive(userId, clientId, tenantId),
        opts.memberships.loadMembership(userId, tenantId, requestId),
        opts.entitlements.isEnabled(tenantId, "mcp.store"),
        opts.memberships.loadPolicyRows(tenantId, requestId),
      ]);
      if (!consented || membership === null || !entitled) return notFound();
      const { roles, branchScope } = membership;
      const principal: McpPrincipal = {
        tenantId,
        userId,
        clientId,
        requestId,
        roles,
        branchScope,
      };
      const matrix = matrixFromRows(opts.catalog, rows);
      const now = opts.now();
      if (!holds(matrix, principal, now, "customers:read")) return notFound();
      const query = LookupInput.safeParse(await req.json().catch(() => null));
      if (!query.success) return new Response(null, { status: 422 });
      const reveal = holds(matrix, principal, now, "customers:view_pii");
      const customer = await opts.lookup({ tenantId, requestId }, query.data, reveal);
      return Response.json({ customer });
    },
  );
  app.post(STORE_MCP_LOOKUP_PATH, async (c) => {
    const res = await guarded(c.req.raw);
    // The token guard answers 400, 401 or 403 with challenge headers; here every refusal is 404.
    return res.status === 200 || res.status === 422 ? res : notFound();
  });
}
