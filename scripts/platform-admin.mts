import pg from "pg";

// Ops path for the reserved platform_admin role (docs/architecture/security.md "Granting platform_admin").
//   node scripts/platform-admin.mts grant  <userId> <operator> <reason>
//   node scripts/platform-admin.mts revoke <userId> <operator> <reason>
// Runs as the migrator role (DATABASE_MIGRATOR_URL): the app roles can only read tenancy.platform_admins, so no tenant
// or API route can grant it. History is kept in the table (granted_by/reason, revoked_at/revoked_by); nothing is deleted.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const [action, userId, operator, reason] = process.argv.slice(2);
const url = process.env["DATABASE_MIGRATOR_URL"];
if (url === undefined || url === "") {
  console.error("DATABASE_MIGRATOR_URL is required");
  process.exit(1);
}
if (
  (action !== "grant" && action !== "revoke") ||
  userId === undefined ||
  !UUID.test(userId) ||
  operator === undefined ||
  reason === undefined ||
  operator.trim() === "" ||
  reason.trim() === "" ||
  operator.length > 200 ||
  reason.length > 200
) {
  console.error(
    "usage: platform-admin.mts <grant|revoke> <userId> <operator> <reason (<=200 chars)>",
  );
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  if (action === "grant") {
    const user = await pool.query("select 1 from identity.users where id = $1", [userId]);
    if (user.rowCount !== 1) throw new Error(`no such user ${userId}`);
    await pool.query(
      `insert into tenancy.platform_admins (user_id, granted_by, reason) values ($1, $2, $3)
       on conflict (user_id) do update
         set granted_by = excluded.granted_by, reason = excluded.reason, granted_at = now(), revoked_at = null, revoked_by = null`,
      [userId, operator, reason],
    );
  } else {
    const res = await pool.query(
      "update tenancy.platform_admins set revoked_at = now(), revoked_by = $2, reason = $3 where user_id = $1 and revoked_at is null",
      [userId, operator, reason],
    );
    if (res.rowCount !== 1) throw new Error(`user ${userId} holds no platform_admin role`);
  }
  console.log(`${action} platform_admin ${userId}: ok`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
