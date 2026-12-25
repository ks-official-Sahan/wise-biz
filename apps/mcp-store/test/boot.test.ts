import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";

import { testDatabase } from "@wise-biz/testing/containers";
import { describe, expect, it, vi } from "vitest";

const APP = join(import.meta.dirname, "..");

/** The variables the compose files hand mcp-store (the image sets NODE_ENV). Nothing here is dialled at boot. */
const ENV = {
  NODE_ENV: "production",
  DATABASE_STORE_MCP_URL: "postgres://wb_store_mcp:boot-test-password@127.0.0.1:1/wise_biz",
  DATABASE_MCP_IDENTITY_URL: "postgres://wb_mcp:boot-test-password@127.0.0.1:1/wise_biz",
  AUTH_URL: "https://shop.example.test",
  AUTH_INTERNAL_URL: "http://127.0.0.1:1",
  STORE_MCP_URL: "https://shop.example.test/mcp",
  MCP_AUDIT_HASH_KEY: "boot-test-audit-hash-key-0123456789ab",
  REDIS_URL: "redis://127.0.0.1:1",
};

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
  const child = spawn(process.execPath, ["--conditions=react-server", "src/main.ts"], {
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
  it("boots from the compose environment and serves its metadata", async () => {
    const port = await freePort();
    const app = boot({ ...ENV, STORE_MCP_PORT: String(port) });
    try {
      await vi.waitFor(
        async () => {
          const res = await fetch(
            `http://127.0.0.1:${String(port)}/.well-known/oauth-protected-resource/mcp`,
          );
          expect(await res.json()).toMatchObject({ resource: ENV.STORE_MCP_URL });
        },
        { timeout: 30_000, interval: 100 },
      );
    } finally {
      app.child.kill("SIGKILL");
      await app.exited;
    }
  });

  it("refuses to start when the tool pool connects as another role", async () => {
    const db = await testDatabase();
    // The password travels in PGPASSWORD: production mode refuses the test container's dev password in the URL.
    const url = new URL(db.url("app"));
    url.password = "";
    try {
      const app = boot({
        ...ENV,
        DATABASE_STORE_MCP_URL: url.href,
        PGPASSWORD: "wb_app",
        STORE_MCP_PORT: String(await freePort()),
      });
      expect(await app.exited).not.toBe(0);
      expect(app.output()).toContain("wb_store_mcp");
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
    ["STORE_MCP_URL", ""],
    ["DATABASE_STORE_MCP_URL", ""],
  ])("refuses to boot when %s is %j, naming the variable and not its value", async (key, value) => {
    const app = boot({ ...ENV, [key]: value });
    expect(await app.exited).not.toBe(0);
    expect(app.output()).toContain(key);
    if (value !== "") expect(app.output()).not.toContain(value);
  });
});
