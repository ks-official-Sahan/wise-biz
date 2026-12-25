import { describe, expect, it } from "vitest";

import { scopeLines, signInHref } from "./oauth.ts";
import { safeNext } from "./safe-next.ts";

describe("signInHref", () => {
  it("brings the signed authorization query back byte for byte after sign-in", () => {
    const search =
      "?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcb&scope=openid+email&sig=a%2Bb%3D";
    const href = signInHref("/connect/business", search);
    const next = new URL(href, "https://console.invalid").searchParams.get("next");
    expect(href.startsWith("/sign-in?next=")).toBe(true);
    expect(safeNext(next)).toBe(`/connect/business${search}`);
  });
});

describe("scopeLines", () => {
  it("says what each requested scope lets the client do", () => {
    expect(scopeLines("openid offline_access")).toEqual([
      { scope: "openid", label: "Confirm who you are" },
      { scope: "offline_access", label: "Stay connected while you are away" },
    ]);
  });

  it("shows a scope it does not know by name instead of hiding it", () => {
    expect(scopeLines("stock:write")).toEqual([{ scope: "stock:write", label: "stock:write" }]);
  });

  it("lists nothing for no scope", () => {
    expect(scopeLines(null)).toEqual([]);
    expect(scopeLines("")).toEqual([]);
  });
});
