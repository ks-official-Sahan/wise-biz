import { PLATFORM_THEME, resolveTheme, safeParseThemeInput, toCssVariables } from "@wise-biz/theme";

const MAX_CACHED = 256;
const cache = new Map<string, string>();

/**
 * The store's published theme as CSS custom properties, computed on the server and memoized per theme JSON. A missing
 * or invalid theme falls back to the platform theme, so a bad row can never break the shop.
 */
export function storeThemeCss(theme: unknown): string {
  const key = JSON.stringify(theme ?? null);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const parsed = theme === null || theme === undefined ? undefined : safeParseThemeInput(theme);
  const css = toCssVariables(
    resolveTheme(
      parsed?.success === true
        ? { platform: PLATFORM_THEME, tenant: parsed.data }
        : { platform: PLATFORM_THEME },
    ),
  );
  // shortcut: drop-all bound instead of LRU; fine while one process serves at most a few hundred live themes.
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(key, css);
  return css;
}
