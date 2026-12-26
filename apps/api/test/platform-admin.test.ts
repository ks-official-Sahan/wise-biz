import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import { createPool, migrate } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** The operator command that grants the platform-admin role: earlier passkeys and sessions end (docs/adr/0055). */
const root = join(import.meta.dirname, "..", "..", "..");
const run = promisify(execFile);

let db: TestDatabase;
let admin: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  await migrate(
    db.url("migrator"),
    ["infra", "audit", "identity", "tenancy"].map((module) => ({
      module,
      dir: join(root, "modules", module, "migrations"),
    })),
  );
  admin = createPool(db.url("admin"), { max: 2 });
});

afterAll(async () => {
  await admin.end();
  await db.drop();
});

const command = (action: "grant" | "revoke", userId: string, reason = "reason") =>
  run(
    process.execPath,
    [join(root, "scripts", "platform-admin.mts"), action, userId, "operator", reason],
    { env: { ...process.env, DATABASE_MIGRATOR_URL: db.url("migrator") } },
  );

async function addAccess(userId: string): Promise<void> {
  await admin.query(
    `insert into identity.passkeys (user_id, public_key, credential_id, counter, device_type, backed_up)
     values ($1, 'key', $2, 0, 'singleDevice', false)`,
    [userId, uuidv7()],
  );
  await admin.query(
    "insert into identity.sessions (user_id, token, expires_at) values ($1, $2, now() + interval '1 day')",
    [userId, uuidv7()],
  );
}

async function user(): Promise<string> {
  const id = uuidv7();
  await admin.query("insert into identity.users (id, name, email) values ($1, 'Ann', $2)", [
    id,
    `${id}@example.test`,
  ]);
  await addAccess(id);
  return id;
}

const state = async (id: string) =>
  (
    await admin.query<{ passkeys: number; sessions: number; active: boolean }>(
      `select (select count(*)::int from identity.passkeys where user_id = $1) passkeys,
              (select count(*)::int from identity.sessions where user_id = $1) sessions,
              exists (select 1 from tenancy.platform_admins where user_id = $1 and revoked_at is null) active`,
      [id],
    )
  ).rows[0];

describe("platform-admin command", () => {
  it("ends the user's earlier passkeys and sessions on a grant, and nobody else's", async () => {
    const [id, other] = [await user(), await user()];
    await command("grant", id);
    expect(await state(id)).toEqual({ passkeys: 0, sessions: 0, active: true });
    expect(await state(other)).toEqual({ passkeys: 1, sessions: 1, active: false });
  });

  it("leaves a current admin's passkeys and sessions alone when granted again", async () => {
    const id = await user();
    await command("grant", id);
    await addAccess(id);
    await command("grant", id, "asked again");
    expect(await state(id)).toEqual({ passkeys: 1, sessions: 1, active: true });
  });

  it("ends them again when the role comes back after a revoke, which itself ends nothing", async () => {
    const id = await user();
    await command("grant", id);
    await addAccess(id);
    await command("revoke", id);
    expect(await state(id)).toEqual({ passkeys: 1, sessions: 1, active: false });
    await command("grant", id);
    expect(await state(id)).toEqual({ passkeys: 0, sessions: 0, active: true });
  });

  it("changes nothing when the grant fails", async () => {
    await expect(command("grant", uuidv7())).rejects.toThrow("no such user");
    const id = await user();
    await admin.query(
      "alter table tenancy.platform_admins add constraint refuse check (reason <> 'refused') not valid",
    );
    await expect(command("grant", id, "refused")).rejects.toThrow("refuse");
    expect(await state(id)).toEqual({ passkeys: 1, sessions: 1, active: false });
  });
});
