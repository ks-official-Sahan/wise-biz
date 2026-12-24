import type pg from "pg";

export interface OAuthGrants {
  /** Whether this user still consents to this client acting for this business. One query (oauth_consents_grant_idx). */
  isActive(userId: string, clientId: string, tenantId: string): Promise<boolean>;
}

export const OAUTH_GRANT_SQL = `select 1
   from identity.oauth_consents c
   join identity.oauth_clients k on k.client_id = c.client_id
  where c.user_id = $1 and c.client_id = $2 and c.reference_id = $3 and k.disabled is not true
  limit 1`;

/** The MCP server's read of the grant; it needs the identity pool but no auth secret. */
export function createOAuthGrants(pool: pg.Pool): OAuthGrants {
  return {
    async isActive(userId, clientId, tenantId) {
      const res = await pool.query(OAUTH_GRANT_SQL, [userId, clientId, tenantId]);
      return res.rows.length > 0;
    },
  };
}
