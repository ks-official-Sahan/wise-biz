import { describe, expect, it } from "vitest";

import { buildCsp, generateNonce, parseMediaOrigin, SECURITY_HEADERS } from "./csp.ts";

describe("buildCsp", () => {
  it("locks scripts and styles to the nonce in production", () => {
    const csp = buildCsp("abc", { dev: false });
    expect(csp).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(csp).toContain("style-src 'self' 'nonce-abc'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("upgrade-insecure-requests");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("ws:");
    expect(csp).not.toContain("unsafe-inline");
  });

  it("allows eval and websockets only in dev", () => {
    const csp = buildCsp("n", { dev: true });
    expect(csp).toContain("'unsafe-eval'");
    expect(csp).toContain("connect-src 'self' ws:");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).not.toContain("upgrade-insecure-requests");
  });

  it("adds the media origin to img-src only", () => {
    const csp = buildCsp("n", { dev: false, mediaOrigin: "https://cdn.example.com" });
    expect(csp).toContain("img-src 'self' data: https://cdn.example.com");
    expect(csp.match(/cdn\.example\.com/g)).toHaveLength(1);
  });
});

describe("parseMediaOrigin", () => {
  it("keeps a bare https origin", () => {
    expect(parseMediaOrigin("https://cdn.example.com/media/", false)).toBe(
      "https://cdn.example.com",
    );
  });
  it("rejects http outside dev, userinfo, wildcards and junk", () => {
    expect(parseMediaOrigin("http://cdn.example.com", false)).toBeUndefined();
    expect(parseMediaOrigin("http://localhost:9000", true)).toBe("http://localhost:9000");
    expect(parseMediaOrigin("https://u:p@cdn.example.com", false)).toBeUndefined();
    expect(parseMediaOrigin("https://*.example.com", false)).toBeUndefined();
    expect(parseMediaOrigin("not a url", false)).toBeUndefined();
    expect(parseMediaOrigin("", false)).toBeUndefined();
    expect(parseMediaOrigin(undefined, false)).toBeUndefined();
  });
});

describe("generateNonce", () => {
  it("is 16 random bytes in base64", () => {
    const a = generateNonce();
    expect(atob(a)).toHaveLength(16);
    expect(generateNonce()).not.toBe(a);
  });
});

it("sends HSTS and nosniff", () => {
  const keys = SECURITY_HEADERS.map((h) => h.key);
  expect(keys).toContain("Strict-Transport-Security");
  expect(keys).toContain("X-Content-Type-Options");
});
