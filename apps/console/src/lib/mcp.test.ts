import { describe, expect, it } from "vitest";

import { clientGuides, storeMcpUrl } from "./mcp.ts";

const URL_ = "https://mcp.example.test/mcp";

describe("Store MCP connect guides", () => {
  it("gives each client its own configuration with the server URL", () => {
    const [desktop, code, cursor, vscode] = clientGuides(URL_);
    expect(desktop?.snippet).toBe(URL_);
    expect(code?.snippet).toBe(`claude mcp add --transport http wise-biz ${URL_}`);
    expect(JSON.parse(cursor?.snippet ?? "")).toEqual({
      mcpServers: { "wise-biz": { url: URL_ } },
    });
    expect(JSON.parse(vscode?.snippet ?? "")).toEqual({
      servers: { "wise-biz": { type: "http", url: URL_ } },
    });
  });

  it("falls back to the local server only outside production", () => {
    expect(storeMcpUrl({ STORE_MCP_URL: URL_, NODE_ENV: "production" })).toBe(URL_);
    expect(storeMcpUrl({ NODE_ENV: "development" })).toBe("http://localhost:3003/mcp");
    expect(storeMcpUrl({ NODE_ENV: "production" })).toBeNull();
    expect(
      storeMcpUrl({ STORE_MCP_URL: "javascript:alert(1)", NODE_ENV: "production" }),
    ).toBeNull();
  });
});
