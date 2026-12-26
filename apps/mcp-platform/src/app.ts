import { createMcpProtectedRequestHandler } from "@better-auth/mcp";
import {
  createMcpHandler,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { appendAudit, withTenantTx } from "@wise-biz/db";
import { isUuidv7, uuidv7 } from "@wise-biz/ids";
import { createPlatformToolRegistry, ToolNotFoundError } from "@wise-biz/mcp-core";
import { PLATFORM_AUTH_BASE_PATH } from "@wise-biz/module-identity";
import { PLATFORM_AUDIT_SCOPE } from "@wise-biz/module-infra";

import { platformTools, scopeTo, TOOL_RATE_LIMIT } from "./tools.ts";

import type { PlatformPrincipal } from "@wise-biz/mcp-core";
import type { PlatformGrants } from "@wise-biz/module-identity";
import type { TenancyPorts } from "@wise-biz/module-tenancy";
import type { HitStore } from "@wise-biz/rate-limit";

/** Runs before anything else, discovery included. A response ends the request; null lets it through. */
export type NetworkGate = (req: Request) => Promise<Response | null>;

export interface PlatformMcpDeps {
  /** Public URL of this server: the only audience it accepts. */
  resource: string;
  /** The platform authorization server's issuer. */
  issuer: string;
  jwksUrl: string;
  /** Where the Cloudflare Access JWT check goes. Required, so no server is built without deciding. */
  networkGate: NetworkGate;
  grants: PlatformGrants;
  admins: Pick<TenancyPorts, "isPlatformAdmin">;
  /** The wb_platform_mcp pool (ADR 0056). */
  pool: Parameters<typeof withTenantTx>[0];
  /** Rate-limit store. Absent or broken = tool calls are refused. */
  redis: HitStore | undefined;
  clock: { now(): number };
  /** MCP_AUDIT_HASH_KEY. */
  auditHashKey: string;
  /** Per user and client. */
  toolLimit?: { limit: number; windowMs: number };
  logger: { error(o: Record<string, unknown>, msg: string): void };
}

const METADATA_PATH = "/.well-known/oauth-protected-resource";

/** The issuer is the public URL tokens name. Only the key download may use an address inside the network. */
export function authEndpoints(publicUrl: string, internalUrl = publicUrl) {
  const base = (url: string) => `${url.replace(/\/+$/, "")}${PLATFORM_AUTH_BASE_PATH}`;
  return { issuer: base(publicUrl), jwksUrl: `${base(internalUrl)}/jwks` };
}

const errorClass = (err: unknown) => (err instanceof Error ? err.name : "unknown");

/** The Platform MCP server: an OAuth resource server for platform staff over stateless Streamable HTTP. */
export function createPlatformMcp(deps: PlatformMcpDeps): (req: Request) => Promise<Response> {
  const { origin, pathname } = new URL(deps.resource);
  const metadataPath = `${METADATA_PATH}${pathname === "/" ? "" : pathname}`;
  const metadata = {
    resource: deps.resource,
    authorization_servers: [deps.issuer],
    bearer_methods_supported: ["header"],
  };
  const registry = createPlatformToolRegistry({
    tools: platformTools,
    limit: deps.toolLimit ?? TOOL_RATE_LIMIT,
    argsHashKey: deps.auditHashKey,
    ports: {
      now: () => deps.clock.now(),
      redis: deps.redis,
      // Starts in the platform audit scope; a tool moves to the business it reads.
      transaction: (p, fn) =>
        withTenantTx(deps.pool, { tenantId: PLATFORM_AUDIT_SCOPE, requestId: p.requestId }, fn),
      audit: async (tx, entry) => {
        await scopeTo(tx, PLATFORM_AUDIT_SCOPE);
        await appendAudit(tx, [entry]);
      },
      onAuditDropped: (p, dropped) => {
        deps.logger.error({ requestId: p.requestId, dropped }, "mcp audit rows dropped");
      },
      onError: (err, p, tool) => {
        deps.logger.error(
          { requestId: p.requestId, tool, errorClass: errorClass(err) },
          "mcp tool failed",
        );
      },
    },
  });

  // Own tool handlers: McpServer's registry would validate arguments before the guard order could run.
  const mcp = createMcpHandler(({ authInfo }) => {
    const principal = authInfo?.extra?.principal as PlatformPrincipal;
    const mcpServer = new McpServer(
      { name: "wise-biz-platform", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    const { server } = mcpServer;
    server.setRequestHandler("tools/list", async () => ({
      tools: await registry.list(principal),
    }));
    server.setRequestHandler("tools/call", async ({ params }) => {
      try {
        return await registry.call(principal, params.name, params.arguments);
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
      const { sub: userId, azp: clientId, sid, exp } = claims;
      if (!isUuidv7(userId) || !isUuidv7(sid) || typeof clientId !== "string") {
        return unauthorized();
      }
      const requestId = uuidv7();
      let grant: Awaited<ReturnType<PlatformGrants["find"]>>;
      let isAdmin: boolean;
      try {
        // A valid signature is not enough: both are read on every call, so revoking is immediate.
        [grant, isAdmin] = await Promise.all([
          deps.grants.find(userId, clientId, sid),
          deps.admins.isPlatformAdmin(userId, requestId),
        ]);
      } catch (err) {
        deps.logger.error({ requestId, errorClass: errorClass(err) }, "mcp grant check failed");
        return new Response(null, { status: 503 });
      }
      // A dead sign-in asks the client to sign in again; a live one without the role learns nothing.
      if (grant === null) return unauthorized();
      if (!isAdmin) return new Response(null, { status: 404 });
      const principal: PlatformPrincipal = {
        userId,
        clientId,
        sid,
        clientName: grant.clientName ?? undefined,
        requestId,
      };
      return mcp.fetch(req, {
        authInfo: {
          token: req.headers.get("authorization")?.split(" ")[1] ?? "",
          clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          ...(typeof exp === "number" && { expiresAt: exp }),
          extra: { principal },
        },
      });
    },
  );

  return async (req) => {
    const refused = await deps.networkGate(req);
    if (refused !== null) return refused;
    const path = new URL(req.url).pathname;
    if (path === metadataPath) return Response.json(metadata);
    if (path === pathname) return guarded(req);
    return new Response(null, { status: 404 });
  };
}
