import { uuidv7 } from "@wise-biz/ids";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenancyPorts } from "../src/index.ts";

import { setup } from "./helpers.ts";

import type pg from "pg";

let pool: pg.Pool;
let migrator: pg.Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ pool, migrator, drop } = await setup());
}, 120_000);
afterAll(async () => {
  await drop();
});

describe("tenancy.platform_admins", () => {
  it("only a granted, unrevoked user is staff; a user cannot see anyone else's row", async () => {
    const [a, b] = [uuidv7(), uuidv7()];
    const ports = createTenancyPorts(pool);
    expect(await ports.isPlatformAdmin(a, "r")).toBe(false);
    await migrator.query(
      "insert into tenancy.platform_admins (user_id, granted_by, reason) values ($1, 'ops', 'test'), ($2, 'ops', 'test')",
      [a, b],
    );
    expect(await ports.isPlatformAdmin(a, "r")).toBe(true);
    await migrator.query(
      "update tenancy.platform_admins set revoked_at = now(), revoked_by = 'ops' where user_id = $1",
      [a],
    );
    expect(await ports.isPlatformAdmin(a, "r")).toBe(false);
    expect(await ports.isPlatformAdmin(b, "r")).toBe(true);
  });

  it("the app role cannot write the table", async () => {
    await expect(
      pool.query(
        "insert into tenancy.platform_admins (user_id, granted_by, reason) values ($1, 'x', 'x')",
        [uuidv7()],
      ),
    ).rejects.toThrow(/permission denied/);
  });
});
