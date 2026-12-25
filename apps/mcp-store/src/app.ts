import { createMcpProtectedRequestHandler } from "@better-auth/mcp";
import {
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { appendAudit, withTenantTx } from "@wise-biz/db";
import { isUuidv7, uuidv7 } from "@wise-biz/ids";
import { createToolRegistry, ToolNotFoundError } from "@wise-biz/mcp-core";
import { CUSTOMERS_PERMISSIONS } from "@wise-biz/module-customers";
import { DEVICE_PERMISSIONS } from "@wise-biz/module-devices";
import { AUTH_BASE_PATH } from "@wise-biz/module-identity";
import { INVENTORY_PERMISSIONS } from "@wise-biz/module-inventory";
import { PRICING_PERMISSIONS } from "@wise-biz/module-pricing";
import { PROCUREMENT_PERMISSIONS } from "@wise-biz/module-procurement";
import { REPORTING_PERMISSIONS } from "@wise-biz/module-reporting";
import { SALES_PERMISSIONS } from "@wise-biz/module-sales";
import { TENANCY_PERMISSIONS } from "@wise-biz/module-tenancy";
import { THEMING_PERMISSIONS } from "@wise-biz/module-theming";
import { createCatalog, matrixFromRows } from "@wise-biz/policy";

import { customerLookup } from "./tools/customer-lookup.ts";
import { explainMetricTools } from "./tools/explain-metric.ts";
import { storeTools, TOOL_RATE_LIMIT } from "./tools.ts";

import type { AiOptions } from "./tools/explain-metric.ts";
import type { ConfirmationStore, McpPrincipal } from "@wise-biz/mcp-core";
import type { OAuthGrants } from "@wise-biz/module-identity";
import type { EntitlementPort } from "@wise-biz/module-kit";
import type { TenancyPorts } from "@wise-biz/module-tenancy";
import type { HitStore } from "@wise-biz/rate-limit";

export interface StoreMcpDeps {
  /** Public URL of this server: the only audience it accepts. */
  resource: string;
  /** The authorization server's issuer (Better Auth base URL plus base path). */
  issuer: string;
  jwksUrl: string;
  grants: OAuthGrants;
  memberships: Pick<TenancyPorts, "loadMembership" | "loadPolicyRows">;
  entitlements: Pick<EntitlementPort, "isEnabled" | "suspended">;
  /** The app-role pool: tool reads and their audit row run in one tenant-scoped transaction. */
  pool: Parameters<typeof withTenantTx>[0];
  /** Rate-limit and confirmation-token store. Absent or broken = tool calls are refused. */
  redis: (HitStore & ConfirmationStore) | undefined;
  clock: { now(): number };
  /** The API's address inside the network, for lookups that need the customer key. */
  apiUrl: string;
  /** MCP_AUDIT_HASH_KEY. */
  auditHashKey: string;
  /** AI providers. None = the AI tools do not exist. */
  ai?: AiOptions;
  /** Per tenant, user and client. */
  toolLimit?: { limit: number; windowMs: number };
  logger: { error(o: Record<string, unknown>, msg: string): void };
}

const METADATA_PATH = "/.well-known/oauth-protected-resource";

/** The issuer is the public URL tokens name. Only the key download may use an address inside the network. */
export function authEndpoints(publicUrl: string, internalUrl = publicUrl) {
  const base = (url: string) => `${url.replace(/\/+$/, "")}${AUTH_BASE_PATH}`;
  return { issuer: base(publicUrl), jwksUrl: `${base(internalUrl)}/jwks` };
}

/** The Store MCP server: an OAuth resource server in front of stateless Streamable HTTP. */
export function createStoreMcp(deps: StoreMcpDeps): (req: Request) => Promise<Response> {
  const { origin, pathname } = new URL(deps.resource);
  const metadataPath = `${METADATA_PATH}${pathname === "/" ? "" : pathname}`;
  const metadata = {
    resource: deps.resource,
    authorization_servers: [deps.issuer],
    bearer_methods_supported: ["header"],
  };
  const catalog = createCatalog(
    [...REPORTING_PERMISSIONS, ...PRICING_PERMISSIONS],
    CUSTOMERS_PERMISSIONS,
    SALES_PERMISSIONS,
    INVENTORY_PERMISSIONS,
    PROCUREMENT_PERMISSIONS,
    TENANCY_PERMISSIONS,
    DEVICE_PERMISSIONS,
    THEMING_PERMISSIONS,
  );
  const registry = createToolRegistry({
    tools: [...storeTools, customerLookup(deps.apiUrl), ...explainMetricTools(deps.pool, deps.ai)],
    limit: deps.toolLimit ?? TOOL_RATE_LIMIT,
    argsHashKey: deps.auditHashKey,
    ports: {
      now: () => deps.clock.now(),
      suspended: (tenantId) => deps.entitlements.suspended(tenantId),
      entitled: (tenantId) => deps.entitlements.isEnabled(tenantId, "mcp.store"),
      // shortcut: one policy read per request; reuse the API's versioned policy cache if this shows up in latency.
      matrix: async (p) =>
        matrixFromRows(catalog, await deps.memberships.loadPolicyRows(p.tenantId, p.requestId)),
      redis: deps.redis,
      confirmations: deps.redis,
      transaction: (p, fn) =>
        withTenantTx(deps.pool, { tenantId: p.tenantId, requestId: p.requestId }, fn),
      audit: (tx, entry) => appendAudit(tx, [entry]),
      onError: (err, p, tool) => {
        deps.logger.error(
          {
            tenant_id: p.tenantId,
            requestId: p.requestId,
            tool,
            errorClass: err instanceof Error ? err.name : "unknown",
          },
          "mcp tool failed",
        );
      },
    },
  });

  // Own tool handlers: McpServer's registry would validate arguments before the guard order could run.
  const mcp = createMcpHandler(({ authInfo, requestInfo }) => {
    const principal = authInfo?.extra?.principal as McpPrincipal;
    const mcpServer = new McpServer(
      { name: "wise-biz-store", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    const { server } = mcpServer;
    server.setRequestHandler("tools/list", async () => ({
      tools: await registry.list(principal),
    }));
    server.setRequestHandler("tools/call", async ({ params }, ctx) => {
      try {
        const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
        const info = envelope?.[CLIENT_INFO_META_KEY] as { name?: string } | undefined;
        // 2025-era clients send their name only on initialize; stateless, so fall back to the user agent.
        const clientName = info?.name ?? requestInfo?.headers.get("user-agent") ?? undefined;
        return await registry.call({ ...principal, clientName }, params.name, params.arguments);
      } catch (err) {
        if (!(err instanceof ToolNotFoundError)) throw err;
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, err.message);
      }
    });
    return mcpServer;
  });

  const unauthorized = () =>
    new Response(null, {
      status: 401,
      headers: {
        "www-authenticate": `Bearer error="invalid_token", resource_metadata="${origin}${metadataPath}"`,
      },
    });

  const guarded = createMcpProtectedRequestHandler(
    { issuer: deps.issuer, audience: deps.resource, jwksUrl: deps.jwksUrl },
    async (req, claims) => {
      const { sub: userId, azp: clientId, tenant_id: tenantId, exp } = claims;
      if (!isUuidv7(userId) || !isUuidv7(tenantId) || typeof clientId !== "string") {
        return unauthorized();
      }
      const requestId = uuidv7();
      let principal: McpPrincipal | undefined;
      try {
        // A valid signature is not enough: consent and membership are read on every call, so revoking is immediate.
        const [consented, membership] = await Promise.all([
          deps.grants.isActive(userId, clientId, tenantId),
          deps.memberships.loadMembership(userId, tenantId, requestId),
        ]);
        if (consented && membership !== null) {
          const { roles, branchScope } = membership;
          principal = {
            tenantId,
            userId,
            clientId,
            requestId,
            roles,
            branchScope,
            bearerToken: req.headers.get("authorization")?.split(" ")[1],
          };
        }
      } catch (err) {
        deps.logger.error(
          {
            tenant_id: tenantId,
            requestId,
            errorClass: err instanceof Error ? err.name : "unknown",
          },
          "mcp grant check failed",
        );
        return new Response(null, { status: 503 });
      }
      if (principal === undefined) return unauthorized();
      return mcp.fetch(req, {
        authInfo: {
          token: principal.bearerToken ?? "",
          clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          ...(typeof exp === "number" && { expiresAt: exp }),
          extra: { principal },
        },
      });
    },
  );

  return (req) => {
    const path = new URL(req.url).pathname;
    if (path === metadataPath) return Promise.resolve(Response.json(metadata));
    if (path === pathname) return guarded(req);
    return Promise.resolve(new Response(null, { status: 404 }));
  };
}
