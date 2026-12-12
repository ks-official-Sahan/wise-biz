import { PLATFORM_THEME, resolveTheme, safeParseThemeInput } from "@wise-biz/theme";

import type { ResolvedTheme } from "@wise-biz/theme";

let platform: ResolvedTheme | undefined;
let tenant: ResolvedTheme | undefined;
let bodyFont: string | undefined;

/** The tenant's uploaded body font once it is registered on this till, else undefined (the curated font). */
export const bodyFontFor = (): string | undefined => bodyFont;

export function setBodyFont(family: string | undefined): void {
  bodyFont = family;
}

/**
 * The theme for this terminal: the tenant's published theme once the synced theme dataset holds one, else the
 * platform theme. Resolution is pure and memoized, so this is cheap to call on every render.
 */
export function themeFor(): ResolvedTheme {
  if (tenant !== undefined) return tenant;
  platform ??= resolveTheme({ platform: PLATFORM_THEME });
  return platform;
}

/**
 * Applies the synced theme row (the `entities.payload` JSON, or undefined when there is none) and returns the id to
 * store in `ui.themeId`, so the layout re-renders. A missing or invalid design falls back to the platform theme: a
 * bad publish must never leave a terminal unstyled.
 */
export function applyTenantTheme(payload: string | undefined): string {
  tenant = undefined;
  if (payload === undefined) return "platform";
  let row: { themeId?: unknown; version?: unknown; input?: unknown };
  try {
    row = JSON.parse(payload) as typeof row;
  } catch {
    return "platform";
  }
  const input = safeParseThemeInput(row.input);
  if (!input.success || typeof row.themeId !== "string" || typeof row.version !== "number")
    return "platform";
  tenant = resolveTheme({ platform: PLATFORM_THEME, tenant: input.data });
  return `${row.themeId}:${String(row.version)}`;
}
