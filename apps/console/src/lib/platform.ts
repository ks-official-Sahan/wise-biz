/** Platform console navigation. Later platform screens add entries here (href under /platform/). */
export interface PlatformNavItem {
  readonly href: `/platform/${string}`;
  readonly label: string;
}
export const PLATFORM_NAV: readonly PlatformNavItem[] = [
  { href: "/platform/plans", label: "Plans" },
  { href: "/platform/tenants", label: "Tenants" },
  { href: "/platform/dead-letters", label: "Dead letters" },
];

/**
 * Decides what the platform layout does with the API's answer to GET /v1/platform/session.
 * 200 admits. Any refusal (401, 403, 404) hides the area as a 404. Anything else is a fault and must surface.
 */
export function platformGate(status: number): "allow" | "hide" | "error" {
  if (status === 200) return "allow";
  if (status === 401 || status === 403 || status === 404) return "hide";
  return "error";
}

/** Same origin rule as proxy.ts: explicit API_ORIGIN, localhost only outside production, never a silent prod fallback. */
export function platformApiOrigin(env: {
  readonly API_ORIGIN?: string;
  readonly NODE_ENV?: string;
}): string | undefined {
  const configured = env.API_ORIGIN;
  if (configured !== undefined && configured !== "") return configured;
  return env.NODE_ENV === "production" ? undefined : "http://localhost:3001";
}
