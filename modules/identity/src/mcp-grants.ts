import type pg from "pg";

/**
 * The connected MCP clients of the business in `app.tenant_id` (docs/adr/0049). Run both inside a tenant transaction
 * as wb_app; see migrations/0004_mcp_grants.sql.
 */
export interface McpGrantTx {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<R>>;
}

export interface McpGrant {
  grantId: string;
  clientId: string;
  /** Chosen by the client at dynamic registration: untrusted text. */
  clientName: string | null;
  userId: string;
  userName: string;
  createdAt: Date;
}

export type RevokedMcpGrant = Pick<McpGrant, "clientId" | "clientName" | "userId">;

/** Newest first. `ownerId` null lists everyone's; pass the caller's id unless they manage the business. */
export async function listMcpGrants(
  tx: McpGrantTx,
  q: { ownerId: string | null; limit: number; after?: string | undefined },
): Promise<McpGrant[]> {
  const res = await tx.query<McpGrant>(
    `select grant_id as "grantId", client_id as "clientId", client_name as "clientName",
            user_id as "userId", user_name as "userName", created_at as "createdAt"
       from identity_api.list_mcp_grants($1, $2, $3)`,
    [q.ownerId, q.after ?? null, q.limit],
  );
  return res.rows;
}

/** Deletes the consent and the client's refresh tokens. Null: no such grant here for this owner. */
export async function revokeMcpGrant(
  tx: McpGrantTx,
  q: { grantId: string; ownerId: string | null },
): Promise<RevokedMcpGrant | null> {
  const res = await tx.query<RevokedMcpGrant>(
    `select client_id as "clientId", client_name as "clientName", user_id as "userId"
       from identity_api.revoke_mcp_grant($1, $2)`,
    [q.grantId, q.ownerId],
  );
  return res.rows[0] ?? null;
}
