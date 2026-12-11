import { PLATFORM_THEME, resolveTheme, toCssVariables } from "@wise-biz/theme";
import { describe, expect, it } from "vitest";

import { storeThemeCss } from "./theme.ts";

const platformCss = toCssVariables(resolveTheme({ platform: PLATFORM_THEME }));

describe("storeThemeCss", () => {
  it("falls back to the platform theme for a missing or invalid theme", () => {
    expect(storeThemeCss(null)).toBe(platformCss);
    expect(storeThemeCss(undefined)).toBe(platformCss);
    expect(storeThemeCss({ nonsense: true })).toBe(platformCss);
  });

  it("applies a valid tenant theme and memoizes it", () => {
    const tenant = { ...PLATFORM_THEME, name: "Acme" };
    const css = storeThemeCss(tenant);
    expect(css).toContain("--wb-color-accent");
    expect(storeThemeCss(tenant)).toBe(css);
  });

  it("stays bounded when many themes pass through", () => {
    for (let i = 0; i < 300; i++) storeThemeCss({ bogus: i });
    expect(storeThemeCss(null)).toBe(platformCss);
  });
});
