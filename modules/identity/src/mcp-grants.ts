import { PLATFORM_CONSENT_REFERENCE } from "./platform-grants.ts";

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
  /** Newest token issued under this grant; null when the client holds no refresh token. */
  lastUsedAt: Date | null;
}

export type RevokedMcpGrant = Pick<McpGrant, "clientId" | "clientName" | "userId">;

/** Newest first. `ownerId` null lists everyone's; pass the caller's id unless they manage the business. */
export async function listMcpGrants(
  tx: McpGrantTx,
  q: { ownerId: string | null; limit: number; after?: string | undefined },
): Promise<McpGrant[]> {
  const res = await tx.query<McpGrant>(
    `select grant_id as "grantId", client_id as "clientId", client_name as "clientName",
            user_id as "userId", user_name as "userName", created_at as "createdAt",
            last_used_at as "lastUsedAt"
       from identity_api.list_mcp_grants($1, $2, $3)`,
    [q.ownerId, q.after ?? null, q.limit],
  );
  return res.rows;
}

/**
 * Every business's grant of one user, for revoking them all. Needs the identity pool (oauth_consents_grant_idx):
 * a password reset has no tenant. Platform grants have no business either: listUserPlatformGrantIds finds those.
 */
export async function listUserMcpGrants(
  identity: McpGrantTx,
  userId: string,
): Promise<{ grantId: string; tenantId: string }[]> {
  const res = await identity.query<{ grantId: string; tenantId: string }>(
    `select id as "grantId", reference_id as "tenantId"
       from identity.oauth_consents
      where user_id = $1 and reference_id is not null and reference_id <> $2`,
    [userId, PLATFORM_CONSENT_REFERENCE],
  );
  return res.rows;
}

/** The user's platform consents (docs/adr/0055). Identity pool; index: oauth_consents_grant_idx (user_id). */
export async function listUserPlatformGrantIds(
  identity: McpGrantTx,
  userId: string,
): Promise<string[]> {
  const res = await identity.query<{ grantId: string }>(
    `select id as "grantId" from identity.oauth_consents where user_id = $1 and reference_id = $2`,
    [userId, PLATFORM_CONSENT_REFERENCE],
  );
  return res.rows.map((r) => r.grantId);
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
