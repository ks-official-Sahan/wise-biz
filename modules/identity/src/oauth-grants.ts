import type pg from "pg";

export interface OAuthGrants {
  /** Whether this user still consents to this client acting for this business. One query (oauth_consents_grant_idx). */
  isActive(userId: string, clientId: string, tenantId: string): Promise<boolean>;
  /** The same read, with the client's registered name (chosen at registration: untrusted text). Null: no grant. */
  find(
    userId: string,
    clientId: string,
    tenantId: string,
  ): Promise<{ clientName: string | null } | null>;
}

export const OAUTH_GRANT_SQL = `select k.name as "clientName"
   from identity.oauth_consents c
   join identity.oauth_clients k on k.client_id = c.client_id
  where c.user_id = $1 and c.client_id = $2 and c.reference_id = $3 and k.disabled is not true
  limit 1`;

/** The MCP server's read of the grant; it needs the identity pool but no auth secret. */
export function createOAuthGrants(pool: pg.Pool): OAuthGrants {
  const find: OAuthGrants["find"] = async (userId, clientId, tenantId) => {
    const res = await pool.query<{ clientName: string | null }>(OAUTH_GRANT_SQL, [
      userId,
      clientId,
      tenantId,
    ]);
    return res.rows[0] ?? null;
  };
  return {
    find,
    isActive: async (userId, clientId, tenantId) =>
      (await find(userId, clientId, tenantId)) !== null,
  };
}
