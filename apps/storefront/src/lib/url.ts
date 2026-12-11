/** Hosts are case-insensitive and may carry a port; one spelling keeps cache keys and canonical URLs stable. */
export function normalizeHost(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  // Hostname labels, optional port; anything else (spaces, slashes, userinfo) is not a host.
  return /^[a-z0-9.-]+(:\d{1,5})?$/.test(host) && !host.startsWith(".") ? host : undefined;
}

/** The shopper-facing origin: https, except plain http on local dev hosts. */
export function siteOrigin(host: string): string {
  const name = host.replace(/:\d+$/, "");
  const local = name === "localhost" || name.endsWith(".localhost") || name === "127.0.0.1";
  return `${local ? "http" : "https"}://${host}`;
}

/** API origin from API_ORIGIN; dev falls back to the local API, production must set it. */
export function apiOrigin(value: string | undefined, production: boolean): string | undefined {
  if (value !== undefined && value !== "") return value.replace(/\/$/, "");
  return production ? undefined : "http://localhost:3001";
}

/**
 * Public storefront API URL. The store host rides in the query as well as the header: caches that ignore Vary (most
 * CDNs, Next's data cache) then still key every response by tenant.
 */
export function publicApiUrl(
  origin: string,
  path: string,
  host: string,
  params: Readonly<Record<string, string | undefined>> = {},
): string {
  const url = new URL(`/v1/storefront/public/${path}`, origin);
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== "") url.searchParams.set(k, v);
  url.searchParams.set("host", host);
  return url.toString();
}

/**
 * CSRF check for the shopper route handlers: the browser's Origin must be this store. A POST without Origin is refused
 * (every browser sends it on cross-site and same-site POSTs alike).
 */
export function sameOrigin(origin: string | null, host: string): boolean {
  if (origin === null) return false;
  try {
    return normalizeHost(new URL(origin).host) === host;
  } catch {
    return false;
  }
}
