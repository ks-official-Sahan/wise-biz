/**
 * Strict nonce-based CSP for the storefront (security.md "Web security"). Same shape as the console: scripts and styles
 * load only with the per-request nonce. Product images may come from the public media origin; nothing else is
 * off-origin. Dev adds 'unsafe-eval' and ws: for React Refresh only.
 */
export function buildCsp(
  nonce: string,
  opts: {
    dev: boolean;
    /** Public media (CDN) origin product images load from. */ mediaOrigin?: string;
  },
): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": [
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      ...(opts.dev ? ["'unsafe-eval'"] : []),
    ],
    // Dev only: Next dev tools inject inline styles; a nonce would make browsers ignore unsafe-inline.
    "style-src": opts.dev ? ["'self'", "'unsafe-inline'"] : ["'self'", `'nonce-${nonce}'`],
    "img-src": ["'self'", "data:", ...(opts.mediaOrigin === undefined ? [] : [opts.mediaOrigin])],
    "font-src": ["'self'"],
    "connect-src": ["'self'", ...(opts.dev ? ["ws:"] : [])],
    "frame-ancestors": ["'none'"],
    "base-uri": ["'none'"],
    "form-action": ["'self'"],
    "object-src": ["'none'"],
    "manifest-src": ["'self'"],
  };
  const parts = Object.entries(directives).map(([k, v]) => `${k} ${v.join(" ")}`);
  if (!opts.dev) parts.push("upgrade-insecure-requests");
  return parts.join("; ");
}

/** 128-bit random nonce, base64 (Web Crypto: works in the Node and Edge runtimes). */
export function generateNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** Static security headers (next.config headers()). The CSP is per request (proxy.ts). */
export const SECURITY_HEADERS: readonly { key: string; value: string }[] = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
  },
];

/**
 * The media origin from STOREFRONT_MEDIA_BASE_URL: a bare https origin (http only in dev). Anything else is ignored,
 * so a bad value can never widen img-src.
 */
export function parseMediaOrigin(value: string | undefined, dev: boolean): string | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    const u = new URL(value);
    const schemeOk = u.protocol === "https:" || (dev && u.protocol === "http:");
    if (!schemeOk || u.username !== "" || u.password !== "" || u.hostname.includes("*"))
      return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}
