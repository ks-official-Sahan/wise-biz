import { isUuidv7 } from "@wise-biz/ids";

import type pg from "pg";

/**
 * `reference_id` of every platform consent and token (docs/adr/0055). Deliberately not a UUID, so it can never equal a
 * business id.
 */
export const PLATFORM_CONSENT_REFERENCE = "platform";

/** How long one passkey sign-in unlocks the platform tools. */
const PASSKEY_MAX_AGE_MINUTES = 60;

const RECENT = `p.verified_at > now() - interval '${String(PASSKEY_MAX_AGE_MINUTES)} minutes'`;

export const RECENT_PASSKEY_SQL = `select 1 from identity.passkey_verifications p
  where p.session_id = $1 and p.user_id = $2 and ${RECENT}`;

export async function hasRecentPasskey(
  pool: pg.Pool,
  sessionId: string,
  userId: string,
): Promise<boolean> {
  const res = await pool.query(RECENT_PASSKEY_SQL, [sessionId, userId]);
  return res.rows.length > 0;
}

/**
 * The conditions of a live platform grant. `identity_api.find_platform_grant` (migration 0009) runs this same text, so a
 * role without access to the identity schema can ask; a test keeps the two equal and checks its indexes.
 */
export const PLATFORM_GRANT_SQL = `select k.name as "clientName"
   from identity.oauth_consents c
   join identity.oauth_clients k on k.client_id = c.client_id
   join identity.sessions s on s.id = $3 and s.user_id = c.user_id
   join identity.passkey_verifications p on p.session_id = s.id and p.user_id = c.user_id
  where c.user_id = $1 and c.client_id = $2 and c.reference_id = '${PLATFORM_CONSENT_REFERENCE}'
    and k.disabled is not true and s.expires_at > now() and ${RECENT}
  limit 1`;

export interface PlatformGrants {
  /**
   * The resource server's check on every request: the consent exists, the client is enabled, the session named by the
   * token's `sid` is live and its passkey sign-in is under 60 minutes old. Anything else, or no `sid`: null. It does not
   * check the platform-admin role; the caller does.
   */
  find(
    userId: string,
    clientId: string,
    sid: string | undefined,
  ): Promise<{ clientName: string | null } | null>;
}

export function createPlatformGrants(pool: pg.Pool): PlatformGrants {
  return {
    async find(userId, clientId, sid) {
      if (!isUuidv7(userId) || !isUuidv7(sid)) return null;
      const res = await pool.query<{ clientName: string | null }>(
        'select client_name as "clientName" from identity_api.find_platform_grant($1, $2, $3)',
        [userId, clientId, sid],
      );
      return res.rows[0] ?? null;
    },
  };
}

/**
 * Password reset: drops the user's platform consents and tokens in one statement. Writes no audit row: the composition
 * root revokes consents with their audit rows first, so only tokens left without a consent remain for this.
 */
export async function revokePlatformGrants(
  identity: Pick<pg.Pool, "query">,
  userId: string,
): Promise<void> {
  await identity.query(
    `with consents as (
       delete from identity.oauth_consents where user_id = $1 and reference_id = $2
     ), access as (
       delete from identity.oauth_access_tokens where user_id = $1 and reference_id = $2
     )
     delete from identity.oauth_refresh_tokens where user_id = $1 and reference_id = $2`,
    [userId, PLATFORM_CONSENT_REFERENCE],
  );
}
