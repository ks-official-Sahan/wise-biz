import { PLATFORM_THEME, SAMPLE_THEMES, resolveTheme } from "@wise-biz/theme";
import { afterEach, describe, expect, it } from "vitest";

import { applyTenantTheme, themeFor } from "../src/ui/theme.ts";

const cafe = SAMPLE_THEMES[0]!;
const row = (input: unknown, version = 3) =>
  JSON.stringify({ themeId: "t1", version, name: "Cafe", input });

describe("applyTenantTheme", () => {
  afterEach(() => applyTenantTheme(undefined));

  it("applies the published tenant theme and names it by id and version", () => {
    expect(applyTenantTheme(row(cafe))).toBe("t1:3");
    expect(themeFor()).toEqual(resolveTheme({ platform: PLATFORM_THEME, tenant: cafe }));
  });

  it("falls back to the platform theme when there is no row", () => {
    applyTenantTheme(row(cafe));
    expect(applyTenantTheme(undefined)).toBe("platform");
    expect(themeFor()).toEqual(resolveTheme({ platform: PLATFORM_THEME }));
  });

  it("falls back to the platform theme when the design is invalid", () => {
    expect(applyTenantTheme(row({ version: 1, name: "x" }))).toBe("platform");
    expect(applyTenantTheme("{not json")).toBe("platform");
    expect(themeFor()).toEqual(resolveTheme({ platform: PLATFORM_THEME }));
  });
});
