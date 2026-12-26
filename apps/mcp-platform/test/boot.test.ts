import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";

import { testDatabase } from "@wise-biz/testing/containers";
import { describe, expect, it, vi } from "vitest";

const APP = join(import.meta.dirname, "..");

/** A production environment. Nothing here is dialled at boot. */
const ENV = {
  NODE_ENV: "production",
  DATABASE_PLATFORM_MCP_URL: "postgres://wb_platform_mcp:boot-test-password@127.0.0.1:1/wise_biz",
  AUTH_URL: "https://shop.example.test",
  AUTH_INTERNAL_URL: "http://127.0.0.1:1",
  PLATFORM_MCP_URL: "https://platform.example.test/mcp",
  MCP_AUDIT_HASH_KEY: "boot-test-audit-hash-key-0123456789ab",
  REDIS_URL: "redis://127.0.0.1:1",
  CF_ACCESS_TEAM_DOMAIN: "https://boot-test.cloudflareaccess.com",
  CF_ACCESS_AUD: "boot-test-audience-tag",
};

const UNGATED = { CF_ACCESS_TEAM_DOMAIN: "", CF_ACCESS_AUD: "" };

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => {
        resolve(port);
      });
    });
  });

/** main.ts in a fresh process with only `env`: no .env file, nothing inherited. */
function boot(env: Record<string, string>) {
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: APP,
    env,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
  }
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  return { child, exited, output: () => output };
}

describe("main.ts", () => {
  it.each([
    ["production, both Access values set", "production", {}, 404],
    ["development, both unset", "development", UNGATED, 200],
    ["test, both unset", "test", UNGATED, 200],
    ["development, both set", "development", {}, 404],
  ])(
    "boots in %s; metadata without the Access header answers",
    async (_name, mode, access, status) => {
      const port = await freePort();
      const app = boot({ ...ENV, ...access, NODE_ENV: mode, PLATFORM_MCP_PORT: String(port) });
      try {
        await vi.waitFor(
          async () => {
            const res = await fetch(
              `http://127.0.0.1:${String(port)}/.well-known/oauth-protected-resource/mcp`,
            );
            expect(res.status).toBe(status);
          },
          { timeout: 30_000, interval: 100 },
        );
      } finally {
        app.child.kill("SIGKILL");
        await app.exited;
      }
    },
  );

  it.each([
    ["production", "CF_ACCESS_TEAM_DOMAIN", UNGATED],
    ["production", "CF_ACCESS_AUD", UNGATED],
    ["production", "CF_ACCESS_AUD", { CF_ACCESS_AUD: "" }],
    ["development", "CF_ACCESS_TEAM_DOMAIN", { CF_ACCESS_TEAM_DOMAIN: "" }],
    ["development", "CF_ACCESS_AUD", { CF_ACCESS_AUD: "" }],
    ["test", "CF_ACCESS_AUD", { CF_ACCESS_AUD: "" }],
  ])("refuses to boot in %s without %s", async (mode, key, access) => {
    const app = boot({ ...ENV, ...access, NODE_ENV: mode });
    expect(await app.exited).not.toBe(0);
    expect(app.output()).toContain(key);
    expect(app.output()).not.toContain("boot-test-audience-tag");
    expect(app.output()).not.toContain("boot-test.cloudflareaccess.com");
  });

  it("refuses to start when the tool pool connects as another role", async () => {
    const db = await testDatabase();
    // The password travels in PGPASSWORD: production mode refuses the test container's dev password in the URL.
    const url = new URL(db.url("app"));
    url.password = "";
    try {
      const app = boot({
        ...ENV,
        DATABASE_PLATFORM_MCP_URL: url.href,
        PGPASSWORD: "wb_app",
        PLATFORM_MCP_PORT: String(await freePort()),
      });
      expect(await app.exited).not.toBe(0);
      expect(app.output()).toContain("wb_platform_mcp");
      expect(app.output()).not.toContain(url.href);
    } finally {
      await db.drop();
    }
  });

  it.each([
    ["REDIS_URL", ""],
    ["REDIS_URL", "localhost:6379"],
    ["MCP_AUDIT_HASH_KEY", ""],
    ["MCP_AUDIT_HASH_KEY", "dev-only-change-me-mcp-audit-hash-key-012345"],
    ["PLATFORM_MCP_URL", ""],
    ["DATABASE_PLATFORM_MCP_URL", ""],
    ["CF_ACCESS_TEAM_DOMAIN", "http://boot-test.cloudflareaccess.com"],
    ["CF_ACCESS_TEAM_DOMAIN", "https://boot-test.example.test"],
    [
      "DATABASE_PLATFORM_MCP_URL",
      "postgres://wb_platform_mcp:wb_platform_mcp@127.0.0.1:1/wise_biz",
    ],
  ])("refuses to boot when %s is %j, naming the variable and not its value", async (key, value) => {
    const app = boot({ ...ENV, [key]: value });
    expect(await app.exited).not.toBe(0);
    expect(app.output()).toContain(key);
    if (value !== "") expect(app.output()).not.toContain(value);
  });
});
