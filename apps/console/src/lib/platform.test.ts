import { describe, expect, it } from "vitest";

import { PLATFORM_NAV, platformApiOrigin, platformGate } from "./platform.ts";

describe("platformGate", () => {
  it("admits only a 200 from the platform session probe", () => {
    expect(platformGate(200)).toBe("allow");
  });

  it("hides the area (404) for every refusal, and surfaces server faults", () => {
    for (const status of [401, 403, 404]) expect(platformGate(status)).toBe("hide");
    for (const status of [500, 502, 503]) expect(platformGate(status)).toBe("error");
  });
});

describe("PLATFORM_NAV", () => {
  it("keeps every entry under /platform", () => {
    for (const item of PLATFORM_NAV) expect(item.href.startsWith("/platform/")).toBe(true);
  });
});

describe("platformApiOrigin", () => {
  it("uses API_ORIGIN when set and never guesses it in production", () => {
    expect(platformApiOrigin({ API_ORIGIN: "https://api.example" })).toBe("https://api.example");
    expect(platformApiOrigin({ API_ORIGIN: "", NODE_ENV: "production" })).toBeUndefined();
    expect(platformApiOrigin({ NODE_ENV: "development" })).toBe("http://localhost:3001");
  });
});
