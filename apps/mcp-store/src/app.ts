import { createMcpProtectedRequestHandler } from "@better-auth/mcp";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { isUuidv7, uuidv7 } from "@wise-biz/ids";
import { AUTH_BASE_PATH } from "@wise-biz/module-identity";

import type { OAuthGrants } from "@wise-biz/module-identity";
import type { TenancyPorts } from "@wise-biz/module-tenancy";

export interface StoreMcpDeps {
  /** Public URL of this server: the only audience it accepts. */
  resource: string;
  /** The authorization server's issuer (Better Auth base URL plus base path). */
  issuer: string;
  jwksUrl: string;
  grants: OAuthGrants;
  memberships: Pick<TenancyPorts, "loadMembership">;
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
  const mcp = createMcpHandler(
    () =>
      new McpServer({ name: "wise-biz-store", version: "0.0.0" }, { capabilities: { tools: {} } }),
  );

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
      let allowed: boolean;
      try {
        // A valid signature is not enough: consent and membership are read on every call, so revoking is immediate.
        const [consented, membership] = await Promise.all([
          deps.grants.isActive(userId, clientId, tenantId),
          deps.memberships.loadMembership(userId, tenantId, requestId),
        ]);
        allowed = consented && membership !== null;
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
      if (!allowed) return unauthorized();
      return mcp.fetch(req, {
        authInfo: {
          token: req.headers.get("authorization")?.split(" ")[1] ?? "",
          clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          ...(typeof exp === "number" && { expiresAt: exp }),
          extra: { userId, tenantId, requestId },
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
