import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { createPool, migrate } from "@wise-biz/db";
import { uuidv7 } from "@wise-biz/ids";
import { testDatabase } from "@wise-biz/testing/containers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFieldCrypto, envKeyWrapper } from "../src/crypto/index.ts";

import type { FieldCrypto } from "../src/crypto/index.ts";
import type { TestDatabase } from "@wise-biz/testing/containers";
import type pg from "pg";

const dir = (m: string) => join(import.meta.dirname, "..", "..", m, "migrations");

let db: TestDatabase;
let pool: pg.Pool;
const wrapper = envKeyWrapper(randomBytes(32));
const T1 = uuidv7();
const T2 = uuidv7();
const R1 = uuidv7();

beforeAll(async () => {
  db = await testDatabase();
  await migrate(db.url("migrator"), [
    { module: "infra", dir: dir("infra") },
    { module: "customers", dir: join(import.meta.dirname, "..", "migrations") },
  ]);
  pool = createPool(db.url("app"), { max: 10 });
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe("envKeyWrapper", () => {
  it("rejects a KEK that is not 32 bytes", () => {
    expect(() => envKeyWrapper(randomBytes(16))).toThrow();
  });
  it("round-trips and binds the AAD", () => {
    const key = randomBytes(32);
    const w = wrapper.wrap(key, "a");
    expect(Buffer.from(wrapper.unwrap(w, "a"))).toEqual(key);
    expect(() => wrapper.unwrap(w, "b")).toThrow();
    expect(wrapper.kekId).toBe("env-v1");
  });
});

describe("field crypto", () => {
  let c: FieldCrypto;
  beforeAll(() => {
    c = createFieldCrypto(wrapper, pool);
  });

  it("round-trips with the documented layout", async () => {
    const blob = await c.encrypt(T1, R1, "phone", "+94770000001");
    expect(blob[0]).toBe(1);
    expect(blob.readUInt32BE(1)).toBe(1);
    expect(blob.length).toBe(5 + 12 + "+94770000001".length + 16);
    expect(await c.decrypt(T1, R1, "phone", blob)).toBe("+94770000001");
  });

  it("is randomized per write", async () => {
    const a = await c.encrypt(T1, R1, "phone", "x");
    const b = await c.encrypt(T1, R1, "phone", "x");
    expect(a.equals(b)).toBe(false);
  });

  it("fails on wrong tenant, record or field", async () => {
    // T2 has keys of its own, so the T2 decrypt fails on the key and AAD, not on a missing keyring.
    const other = await c.encrypt(T2, R1, "phone", "y");
    expect(await c.decrypt(T2, R1, "phone", other)).toBe("y");
    const blob = await c.encrypt(T1, R1, "phone", "x");
    await expect(c.decrypt(T2, R1, "phone", blob)).rejects.toThrow();
    // a T2 blob relabelled as T1 (same version header) does not open under T1
    await expect(c.decrypt(T1, R1, "phone", other)).rejects.toThrow();
    await expect(c.decrypt(T1, uuidv7(), "phone", blob)).rejects.toThrow();
    await expect(c.decrypt(T1, R1, "email", blob)).rejects.toThrow();
  });

  it("fails on tampering at any region", async () => {
    const blob = await c.encrypt(T1, R1, "phone", "x");
    for (const i of [0, 4, 6, 18, blob.length - 1]) {
      const t = Buffer.from(blob);
      t[i] = (t[i] ?? 0) ^ 1;
      await expect(c.decrypt(T1, R1, "phone", t)).rejects.toThrow();
    }
    await expect(c.decrypt(T1, R1, "phone", blob.subarray(0, 10))).rejects.toThrow();
  });

  it("fails with a different KEK", async () => {
    const blob = await c.encrypt(T1, R1, "phone", "x");
    const other = createFieldCrypto(envKeyWrapper(randomBytes(32)), pool);
    await expect(other.decrypt(T1, R1, "phone", blob)).rejects.toThrow();
  });

  it("rotate: new writes use the new version, old rows still decrypt", async () => {
    const old = await c.encrypt(T1, R1, "note", "old");
    expect(await c.rotate(T1)).toBe(2);
    const fresh = await c.encrypt(T1, R1, "note", "new");
    expect(fresh.readUInt32BE(1)).toBe(2);
    expect(await c.decrypt(T1, R1, "note", old)).toBe("old");
    // a fresh instance (cold cache) reads both versions from the database
    const cold = createFieldCrypto(wrapper, pool);
    expect(await cold.decrypt(T1, R1, "note", old)).toBe("old");
    expect(await cold.decrypt(T1, R1, "note", fresh)).toBe("new");
  });

  it("lookup hash is stable per tenant and differs across tenants", async () => {
    const a1 = await c.lookupHash(T1, "+94770000001");
    expect(a1.equals(await c.lookupHash(T1, "+94770000001"))).toBe(true);
    expect(a1.equals(await c.lookupHash(T2, "+94770000001"))).toBe(false);
    expect(a1.equals(await c.lookupHash(T1, "+94770000002"))).toBe(false);
  });

  it("concurrent first use across instances converges on one key set", async () => {
    const t = uuidv7();
    const [x, y] = [createFieldCrypto(wrapper, pool), createFieldCrypto(wrapper, pool)];
    const [bx, by] = await Promise.all([x.encrypt(t, R1, "f", "a"), y.encrypt(t, R1, "f", "b")]);
    expect(await y.decrypt(t, R1, "f", bx)).toBe("a");
    expect(await x.decrypt(t, R1, "f", by)).toBe("b");
  });
});
