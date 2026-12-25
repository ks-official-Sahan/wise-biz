import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { proxy } from "./proxy.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("console proxy", () => {
  it("sends /v1 to the API origin read at run time, query included", () => {
    vi.stubEnv("API_ORIGIN", "https://api.example.test");
    const res = proxy(
      new NextRequest("http://console.test/v1/sync/changes?dataset=catalog&cursor=5"),
    );
    expect(res.headers.get("x-middleware-rewrite")).toBe(
      "https://api.example.test/v1/sync/changes?dataset=catalog&cursor=5",
    );
  });

  it("sends the OAuth discovery documents and /mcp to their services", () => {
    vi.stubEnv("API_ORIGIN", "https://api.example.test");
    vi.stubEnv("MCP_ORIGIN", "https://mcp.example.test");
    const to = (path: string) =>
      proxy(new NextRequest(`http://console.test${path}`)).headers.get("x-middleware-rewrite");
    expect(to("/.well-known/oauth-authorization-server/v1/auth")).toBe(
      "https://api.example.test/.well-known/oauth-authorization-server/v1/auth",
    );
    expect(to("/.well-known/oauth-protected-resource/mcp")).toBe(
      "https://mcp.example.test/.well-known/oauth-protected-resource/mcp",
    );
    expect(to("/mcp")).toBe("https://mcp.example.test/mcp");
    expect(to("/mcp-notes")).toBeNull();
  });

  it("has no /mcp in production when MCP_ORIGIN is unset", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MCP_ORIGIN", "");
    expect(proxy(new NextRequest("http://console.test/mcp")).status).toBe(404);
  });

  it("falls back to the local API origin and leaves pages alone", () => {
    vi.stubEnv("API_ORIGIN", "");
    const page = proxy(new NextRequest("http://console.test/sales"));
    expect(page.headers.get("x-middleware-rewrite")).toBeNull();
    expect(page.headers.get("content-security-policy")).toContain("nonce-");
  });

  it("says what is missing instead of falling back to localhost in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("API_ORIGIN", "");
    const res = proxy(new NextRequest("http://console.test/v1/anything"));
    expect(res.status).toBe(502);
  });
});
