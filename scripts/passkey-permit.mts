import pg from "pg";

// Lets one platform admin, in one signed-in session, enrol one passkey in the next 15 minutes: their first, or after
// losing theirs. The admin reads you the session id from the refusal; check who is asking before you run this
// (docs/architecture/deployment.md "Platform admin passkeys").
//   node scripts/passkey-permit.mts <userId> <sessionId> <operator> <reason>
// Runs as the migrator role (DATABASE_MIGRATOR_URL): no runtime role can create a permit.

// The platform audit scope (modules/infra/src/platform-flags.ts).
const PLATFORM_AUDIT_SCOPE = "00000000-0000-7000-8000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const [userId, sessionId, operator, reason] = process.argv.slice(2);
const url = process.env["DATABASE_MIGRATOR_URL"];
if (url === undefined || url === "") {
  console.error("DATABASE_MIGRATOR_URL is required");
  process.exit(1);
}
if (
  userId === undefined ||
  !UUID.test(userId) ||
  sessionId === undefined ||
  !UUID.test(sessionId) ||
  operator === undefined ||
  reason === undefined ||
  operator.trim() === "" ||
  reason.trim() === "" ||
  operator.length > 200 ||
  reason.length > 200
) {
  console.error("usage: passkey-permit.mts <userId> <sessionId> <operator> <reason (<=200 chars)>");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  await client.query("begin");
  const admin = await client.query(
    "select 1 from tenancy.platform_admins where user_id = $1 and revoked_at is null for share",
    [userId],
  );
  if (admin.rowCount !== 1) throw new Error(`user ${userId} is not a platform admin`);
  const session = await client.query(
    "select 1 from identity.sessions where id = $1 and user_id = $2 and expires_at > now()",
    [sessionId, userId],
  );
  if (session.rowCount !== 1) throw new Error(`user ${userId} has no live session ${sessionId}`);
  const permit = await client.query<{ expires_at: Date }>(
    `insert into identity.passkey_permits (user_id, session_id) values ($1, $2)
     on conflict (user_id) do update
       set session_id = excluded.session_id, expires_at = excluded.expires_at, created_at = excluded.created_at
     returning expires_at`,
    [userId, sessionId],
  );
  const expiresAt = permit.rows[0]?.expires_at.toISOString();
  await client.query("select set_config('app.tenant_id', $1, true)", [PLATFORM_AUDIT_SCOPE]);
  await client.query(
    `insert into audit.audit_log (tenant_id, actor_type, actor_id, action, entity, entity_id, after, reason, request_id)
     values ($1, 'system', $2, 'identity.passkey_permit.created', 'identity.passkey_permit', $3, $4, $5, uuidv7()::text)`,
    [PLATFORM_AUDIT_SCOPE, operator, userId, JSON.stringify({ sessionId, expiresAt }), reason],
  );
  await client.query("commit");
  console.log(`passkey permit for ${userId}: ok, expires ${String(expiresAt)}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  // Closing the connection rolls back anything uncommitted.
  await client.end();
}
