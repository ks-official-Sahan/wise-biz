import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import { createPool, migrate } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { PLATFORM_AUDIT_SCOPE } from "@wise-biz/module-infra";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

/** The operator command that lets a platform admin enrol a passkey (docs/adr/0055). */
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

const command = (...args: string[]) =>
  run(process.execPath, [join(root, "scripts", "passkey-permit.mts"), ...args], {
    env: { ...process.env, DATABASE_MIGRATOR_URL: db.url("migrator") },
  });

async function user(platformAdmin: boolean): Promise<string> {
  const id = uuidv7();
  await admin.query("insert into identity.users (id, name, email) values ($1, 'Ann', $2)", [
    id,
    `${id}@example.test`,
  ]);
  if (platformAdmin) {
    await admin.query(
      "insert into tenancy.platform_admins (user_id, granted_by, reason) values ($1, 'test', 'test')",
      [id],
    );
  }
  return id;
}

async function session(userId: string, expires = "1 day"): Promise<string> {
  const id = uuidv7();
  await admin.query(
    "insert into identity.sessions (id, user_id, token, expires_at) values ($1, $2, $3, now() + $4::interval)",
    [id, userId, `token-${id}`, expires],
  );
  return id;
}

const permits = async (id: string) =>
  (
    await admin.query<{ session_id: string; minutes: number }>(
      "select session_id, round(extract(epoch from expires_at - created_at) / 60)::int minutes from identity.passkey_permits where user_id = $1",
      [id],
    )
  ).rows;

const audit = async (id: string) =>
  (
    await admin.query<Record<"tenant_id" | "actor_id" | "action" | "reason", string>>(
      "select tenant_id, actor_id, action, reason from audit.audit_log where entity_id = $1 order by at, id",
      [id],
    )
  ).rows;

describe("passkey-permit command", () => {
  it("creates one 15 minute permit and its audit row, printing no secret", async () => {
    const id = await user(true);
    const [first, second] = [await session(id), await session(id)];
    const { stdout } = await command(id, first, "operator", "first passkey");
    await command(id, second, "operator", "asked again");
    expect(await permits(id)).toEqual([{ session_id: second, minutes: 15 }]);
    expect(await audit(id)).toEqual(
      ["first passkey", "asked again"].map((reason) => ({
        tenant_id: PLATFORM_AUDIT_SCOPE,
        actor_id: "operator",
        action: "identity.passkey_permit.created",
        reason,
      })),
    );
    expect(stdout).not.toContain("postgres");
  });

  it("refuses a user who is not a platform admin, now or any longer", async () => {
    const plain = await user(false);
    const former = await user(true);
    await admin.query(
      "update tenancy.platform_admins set revoked_at = now(), revoked_by = 'test' where user_id = $1",
      [former],
    );
    for (const id of [plain, former, uuidv7()]) {
      const sessionId = id === plain || id === former ? await session(id) : uuidv7();
      await expect(command(id, sessionId, "operator", "reason")).rejects.toThrow(
        "not a platform admin",
      );
      expect(await permits(id)).toEqual([]);
      expect(await audit(id)).toEqual([]);
    }
  });

  it("refuses a session that is another user's, expired or unknown", async () => {
    const [id, other] = [await user(true), await user(true)];
    for (const sessionId of [await session(other), await session(id, "-1 minute"), uuidv7()]) {
      await expect(command(id, sessionId, "operator", "reason")).rejects.toThrow(
        "has no live session",
      );
      expect(await permits(id)).toEqual([]);
      expect(await audit(id)).toEqual([]);
    }
  });
});
