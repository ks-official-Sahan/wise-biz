/** Trim, lowercase, basic shape check (one @, a dotted domain, no spaces), max 254 characters. */
export function normalizeEmail(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (s.length > 254 || !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(s)) return null;
  return s;
}
