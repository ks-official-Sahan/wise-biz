import { createPublicKey, verify } from "node:crypto";
import path from "node:path";

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { createDisplayController } from "../src/main/display.ts";
import { createHardwareService } from "../src/main/hardware.ts";
import { registerIpc } from "../src/main/ipc.ts";
import { createKeyring } from "../src/main/keyring.ts";
import { createKiosk } from "../src/main/kiosk.ts";
import {
  APP_ORIGIN,
  buildCsp,
  forbiddenSwitches,
  isAllowedNavigation,
  isTrustedSender,
  needsHtmlFallback,
  resolveAsset,
} from "../src/main/security.ts";
import { createStorageService } from "../src/main/storage.ts";
import { createVaultStore } from "../src/main/vault.ts";
import { ALL_CHANNELS, CHANNELS } from "../src/shared/channels.ts";

import type { Driver } from "../src/main/storage.ts";
import type { SafeStorage, VaultFiles } from "../src/main/vault.ts";

const shell = () => ({
  display: createDisplayController({
    screens: () => [],
    primaryId: () => undefined,
    open: () => {
      throw new Error("no windows in unit tests");
    },
    load: () => null,
    save: () => undefined,
  }),
  kiosk: createKiosk({
    load: () => undefined,
    save: () => undefined,
    now: Date.now,
    apply: () => undefined,
  }),
});

const hw = () =>
  createHardwareService({
    loadConfig: () => undefined,
    saveConfig: () => undefined,
    connect: () => {
      throw new Error("no network in unit tests");
    },
    openSerial: () => Promise.reject(new Error("no serial in unit tests")),
    listSerial: () => Promise.resolve([]),
  });

const storage = () =>
  createStorageService({
    dir: "mem",
    join: (_d, n) => (n === "" ? "" : ":memory:"),
    open: (f) => new Database(f) as unknown as Driver,
    remove: () => undefined,
  });

describe("forbidden start-up switches", () => {
  it("finds debugging and sandbox-weakening switches, with or without a value", () => {
    expect(
      forbiddenSwitches([
        "--remote-debugging-port=9222",
        "--REMOTE-DEBUGGING-PIPE",
        "--remote-allow-origins=*",
        "--inspect=0.0.0.0:9229",
        "--inspect-brk",
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--disable-web-security",
      ]),
    ).toEqual([
      "--remote-debugging-port",
      "--REMOTE-DEBUGGING-PIPE",
      "--remote-allow-origins",
      "--inspect",
      "--inspect-brk",
      "--no-sandbox",
      "--disable-gpu-sandbox",
      "--disable-web-security",
    ]);
  });

  it("leaves ordinary arguments alone", () => {
    expect(
      forbiddenSwitches(["--lang=en", "--inspector-note", "/opt/app/--no-sandbox.txt"]),
    ).toEqual([]);
  });
});

describe("navigation and assets", () => {
  it("allows only the app origin", () => {
    expect(isAllowedNavigation(`${APP_ORIGIN}/sell`)).toBe(true);
    expect(isAllowedNavigation("https://evil.example/")).toBe(false);
    expect(isAllowedNavigation("file:///etc/passwd")).toBe(false);
    expect(isAllowedNavigation("app://other/")).toBe(false);
    expect(isAllowedNavigation("not a url")).toBe(false);
    expect(isTrustedSender(undefined)).toBe(false);
    expect(isTrustedSender("https://evil.example/")).toBe(false);
    expect(isTrustedSender(`${APP_ORIGIN}/`)).toBe(true);
  });

  it("keeps asset paths inside the bundle", () => {
    const root = path.resolve("bundle");
    expect(resolveAsset(root, "/")).toBe(path.join(root, "index.html"));
    expect(resolveAsset(root, "/_expo/static/app.js")).toBe(path.join(root, "_expo/static/app.js"));
    expect(resolveAsset(root, "/../secret")).toBeUndefined();
    expect(resolveAsset(root, "/%2e%2e/secret")).toBeUndefined();
    expect(resolveAsset(root, "/a%00b")).toBeUndefined();
    expect(resolveAsset(root, "/a\\..\\b")).toBeUndefined();
    expect(resolveAsset(root, "/%E0%A4%A")).toBeUndefined();
    expect(needsHtmlFallback("/enroll")).toBe(true);
    expect(needsHtmlFallback("/app.js")).toBe(false);
  });

  it("builds a CSP that names only the API origin", () => {
    const csp = buildCsp({ apiOrigin: "https://api.example.com" });
    expect(csp).toContain("connect-src 'self' https://api.example.com");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/(?<!wasm-)unsafe-eval/);
    expect(csp).not.toContain("ws://");
    expect(buildCsp({ apiOrigin: "http://localhost:3000", dev: true })).toContain(
      "ws://localhost:*",
    );
  });
});

describe("storage service", () => {
  it("round-trips rows, transactions and rollbacks", () => {
    const s = storage();
    expect(() => {
      s.exec("SELECT 1");
    }).toThrow("not open");
    s.open("dev-1");
    s.open("dev-1");
    expect(() => {
      s.open("dev-2");
    }).toThrow("already open");
    s.exec("CREATE TABLE t (id integer PRIMARY KEY, v text)");
    s.begin();
    expect(s.run("INSERT INTO t (v) VALUES (?)", ["a"])).toEqual({ changes: 1 });
    s.rollback();
    expect(s.all("SELECT * FROM t")).toEqual([]);
    s.begin();
    s.run("INSERT INTO t (v) VALUES (?)", ["b"]);
    s.commit();
    expect(s.get("SELECT v FROM t WHERE id = ?", [1])).toEqual({ v: "b" });
    expect(s.get("SELECT v FROM t WHERE id = ?", [9])).toBeUndefined();
    expect(s.run("SELECT * FROM t")).toEqual({ changes: 0 });
    expect(s.all("INSERT INTO t (v) VALUES ('c')")).toEqual([]);
    expect(s.get("INSERT INTO t (v) VALUES ('d')")).toBeUndefined();
    expect(s.all("SELECT count(*) AS n FROM t")).toEqual([{ n: 3 }]);
    s.close();
    expect(s.isOpen()).toBe(false);
  });

  it("wipe closes the database it opened and deletes its three files, and nothing else", () => {
    const removed: string[] = [];
    const s = createStorageService({
      dir: "/data",
      join: (d, n) => `${d}/${n}`,
      open: () => new Database(":memory:") as unknown as Driver,
      remove: (f) => void removed.push(f),
    });
    s.wipe();
    expect(removed).toEqual([]);
    s.open("dev-1");
    s.close();
    s.wipe();
    expect(s.isOpen()).toBe(false);
    expect(removed).toEqual([
      "/data/wise-biz-dev-1.db-wal",
      "/data/wise-biz-dev-1.db-shm",
      "/data/wise-biz-dev-1.db",
    ]);
    s.wipe();
    expect(removed).toHaveLength(3);
    s.open("dev-2");
    s.wipe();
    expect(s.isOpen()).toBe(false);
    expect(removed.slice(3)).toEqual([
      "/data/wise-biz-dev-2.db-wal",
      "/data/wise-biz-dev-2.db-shm",
      "/data/wise-biz-dev-2.db",
    ]);
  });

  it("refuses bad ids, statements and parameters", () => {
    const s = storage();
    for (const id of ["", "../x", "a b", 5, "x".repeat(65)])
      expect(() => {
        s.open(id);
      }).toThrow("Invalid device id");
    s.open("dev");
    expect(() => s.run("", [])).toThrow("Invalid statement");
    expect(() => s.run("x".repeat(70_000))).toThrow("Invalid statement");
    expect(() => s.run("SELECT ?", "no")).toThrow("Invalid parameters");
    expect(() => s.run("SELECT ?", [{}])).toThrow("Invalid parameter type");
    expect(() => s.run("SELECT ?", new Array<number>(1000).fill(1))).toThrow("Invalid parameters");
    s.run("SELECT ?, ?, ?, ?, ?", [1n, null, new Uint8Array(2), "x", 1.5]);
  });

  it("caches statements up to a limit", () => {
    const s = storage();
    s.open("dev");
    for (let i = 0; i < 200; i++) expect(s.get(`SELECT ${String(i)} AS n`)).toEqual({ n: i });
  });
});

describe("vault", () => {
  const make = (strong: boolean, files: Map<string, Uint8Array>) => {
    const safe: SafeStorage = {
      isStrong: () => Promise.resolve(strong),
      encryptString: (s) => Promise.resolve(new TextEncoder().encode(`enc:${btoa(s)}`)),
      decryptString: (b) => {
        const t = new TextDecoder().decode(b);
        if (!t.startsWith("enc:")) return Promise.reject(new Error("bad"));
        return Promise.resolve(atob(t.slice(4)));
      },
    };
    const fs: VaultFiles = {
      read: (f) => files.get(f),
      write: (f, d) => void files.set(f, d),
      remove: (f) => void files.delete(f),
    };
    return createVaultStore({ file: "id.bin", safe, files: fs });
  };

  it("stores only encrypted bytes and reads them back", async () => {
    const files = new Map<string, Uint8Array>();
    const v = make(true, files);
    expect(await v.load()).toBeUndefined();
    await v.save('{"secretKey":"s3cret"}');
    expect(new TextDecoder().decode(files.get("id.bin"))).not.toContain('{"secretKey"');
    expect(await v.load()).toBe('{"secretKey":"s3cret"}');
    v.clear();
    expect(await v.load()).toBeUndefined();
  });

  it("treats an undecryptable file as absent and refuses a weak key store", async () => {
    const files = new Map<string, Uint8Array>([["id.bin", new TextEncoder().encode("garbage")]]);
    expect(await make(true, files).load()).toBeUndefined();
    const weak = make(false, new Map());
    await expect(weak.save("x")).rejects.toThrow("no protected key store");
    await expect(make(true, new Map()).save("")).rejects.toThrow("Invalid vault value");
    await expect(make(true, new Map()).save(5)).rejects.toThrow("Invalid vault value");
  });
});

/** A keyring over an in-memory "encrypted" file, like the vault tests. */
function memoryKeyring(files = new Map<string, Uint8Array>()) {
  const store = createVaultStore({
    file: "keys.bin",
    safe: {
      isStrong: () => Promise.resolve(true),
      encryptString: (s) => Promise.resolve(new TextEncoder().encode(`enc:${btoa(s)}`)),
      decryptString: (b) => Promise.resolve(atob(new TextDecoder().decode(b).slice(4))),
    },
    files: {
      read: (f) => files.get(f),
      write: (f, d) => void files.set(f, d),
      remove: (f) => void files.delete(f),
    },
  });
  return { keyring: createKeyring({ store }), files };
}

describe("keyring", () => {
  const ID = "0198f3a2-aaaa-7bbb-8ccc-1234567890ab";
  const message = new TextEncoder().encode("signature base");

  it("signs in the main process; the signature verifies under the public key and no secret is returned", async () => {
    const { keyring, files } = memoryKeyring();
    const publicKey = await keyring.generate(ID);
    expect(publicKey).toHaveLength(32);
    const signature = await keyring.sign(ID, message);
    expect(signature).toHaveLength(64);
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey).toString("base64url") },
      format: "jwk",
    });
    expect(verify(null, message, key, signature)).toBe(true);
    expect(await keyring.open(ID)).toEqual(publicKey);
    // What reaches the disk is the encrypted form, not the PKCS#8 key.
    expect(new TextDecoder().decode(files.get("keys.bin"))).toMatch(/^enc:/);
  });

  it("keeps its keys across a restart, forgets a removed key, and never replaces one", async () => {
    const a = memoryKeyring();
    const publicKey = await a.keyring.generate(ID);
    const again = memoryKeyring(a.files).keyring;
    expect(await again.open(ID)).toEqual(publicKey);
    await expect(again.generate(ID)).rejects.toThrow("already exists");
    await again.remove(ID);
    expect(await again.open(ID)).toBeUndefined();
    await expect(again.sign(ID, message)).rejects.toThrow("No such key");
    await again.remove(ID);
  });

  it("refuses bad ids and messages, and caps the number of keys", async () => {
    const { keyring } = memoryKeyring();
    for (const bad of ["", "short", "../../etc/passwd-0000", 5, undefined])
      await expect(keyring.generate(bad)).rejects.toThrow("Invalid key id");
    await keyring.generate(ID);
    await expect(keyring.sign(ID, "text")).rejects.toThrow("Invalid message");
    await expect(keyring.sign(ID, new Uint8Array(70_000))).rejects.toThrow("Invalid message");
    for (let i = 0; i < 7; i++) await keyring.generate(`key-number-${String(i)}`);
    await expect(keyring.generate("one-too-many-keys")).rejects.toThrow("Too many keys");
  });

  it("generates two keys at once without losing one", async () => {
    const { keyring } = memoryKeyring();
    await Promise.all([keyring.generate("concurrent-key-1"), keyring.generate("concurrent-key-2")]);
    expect(await keyring.open("concurrent-key-1")).toBeDefined();
    expect(await keyring.open("concurrent-key-2")).toBeDefined();
  });
});

describe("ipc", () => {
  it("registers exactly the allowlisted channels and checks the sender", async () => {
    const handlers = new Map<
      string,
      (e: { senderFrame?: { url: string } | null }, ...a: unknown[]) => unknown
    >();
    const s = storage();
    registerIpc(
      { handle: (c, l) => void handlers.set(c, l) },
      {
        storage: s,
        hardware: hw(),
        ...shell(),
        keyring: memoryKeyring().keyring,
        vault: createVaultStore({
          file: "f",
          safe: {
            isStrong: () => Promise.resolve(true),
            encryptString: () => Promise.resolve(new Uint8Array()),
            decryptString: () => Promise.resolve("v"),
          },
          files: { read: () => new Uint8Array(1), write: () => undefined, remove: () => undefined },
        }),
      },
    );
    expect([...handlers.keys()].sort()).toEqual([...ALL_CHANNELS].sort());
    const ok = { senderFrame: { url: `${APP_ORIGIN}/` } };
    const call = (channel: string, e: { senderFrame?: { url: string } | null }, ...a: unknown[]) =>
      Promise.resolve(handlers.get(channel)?.(e, ...a));
    const evil = { senderFrame: { url: "https://evil.example/" } };
    await expect(call(CHANNELS.dbExec, evil, "SELECT 1")).rejects.toThrow("Untrusted sender");
    await expect(call(CHANNELS.dbExec, { senderFrame: null }, "SELECT 1")).rejects.toThrow(
      "Untrusted sender",
    );
    await expect(call(CHANNELS.dbExec, ok, "SELECT 1")).rejects.toThrow("not open");
    await call(CHANNELS.dbOpen, ok, "dev");
    expect(await call(CHANNELS.dbAll, ok, "SELECT 1 AS n")).toEqual([{ n: 1 }]);
    expect(await call(CHANNELS.vaultLoad, ok)).toBe("v");
    await call(CHANNELS.dbClose, ok);
  });
});

describe("hardening", () => {
  it("refuses statements that reach outside the device database", () => {
    const s = storage();
    s.open("dev");
    for (const sql of [
      "ATTACH DATABASE 'x.db' AS x",
      "  detach x",
      "VACUUM INTO 'copy.db'",
      "PRAGMA synchronous = OFF",
      "PRAGMA journal_mode = DELETE",
      "PRAGMA writable_schema = 1",
      "SELECT load_extension('x')",
      "SELECT 1; PRAGMA cache_size = 1",
      "SELECT 1; ATTACH DATABASE 'x' AS x",
      "/**/ATTACH DATABASE '/tmp/x.db' AS x",
      "-- c\nPRAGMA writable_schema=1",
      "/* */ VACUUM INTO '/tmp/copy.db'",
    ])
      expect(() => {
        s.exec(sql);
      }, sql).toThrow("not allowed");
    // The exact statement `openLocalDb` sends when it opens a database.
    s.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;",
    );
    s.exec("PRAGMA journal_mode = WAL");
    s.exec("PRAGMA synchronous = FULL");
    s.exec("PRAGMA foreign_keys = ON");
    expect(s.all("PRAGMA user_version")).toEqual([{ user_version: 0 }]);
  });

  it("answers only the top-level frame of the app", async () => {
    const handlers = new Map<
      string,
      (e: { senderFrame?: { url: string; parent?: unknown } | null }, ...a: unknown[]) => unknown
    >();
    registerIpc(
      {
        handle: (c, l) => {
          handlers.set(c, l);
        },
      },
      {
        storage: storage(),
        hardware: hw(),
        ...shell(),
        keyring: memoryKeyring().keyring,
        vault: createVaultStore({
          file: "f",
          safe: {
            isStrong: () => Promise.resolve(true),
            encryptString: () => Promise.resolve(new Uint8Array()),
            decryptString: () => Promise.resolve("v"),
          },
          files: { read: () => undefined, write: () => undefined, remove: () => undefined },
        }),
      },
    );
    const child = { senderFrame: { url: `${APP_ORIGIN}/`, parent: {} } };
    await expect(Promise.resolve(handlers.get(CHANNELS.vaultLoad)?.(child))).rejects.toThrow(
      "Untrusted sender",
    );
  });

  it("does not release the identity on a weak key store", async () => {
    const files = new Map([["id.bin", new Uint8Array([1])]]);
    const v = createVaultStore({
      file: "id.bin",
      safe: {
        isStrong: () => Promise.resolve(false),
        encryptString: () => Promise.resolve(new Uint8Array()),
        decryptString: () => Promise.resolve("secret"),
      },
      files: { read: (f) => files.get(f), write: () => undefined, remove: () => undefined },
    });
    expect(await v.load()).toBeUndefined();
  });
});
