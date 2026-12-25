/** Helpers of the Store MCP connect pages (ADR 0049). The query string is signed by the API: never rebuild it. */

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  openid: "Confirm who you are",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected while you are away",
};

export function scopeLines(scope: string | null): { scope: string; label: string }[] {
  return (scope ?? "")
    .split(" ")
    .filter(Boolean)
    .map((name) => ({ scope: name, label: SCOPE_LABELS[name] ?? name }));
}

export function signInHref(path: `/connect/${string}`, search: string): `/sign-in?next=${string}` {
  return `/sign-in?next=${encodeURIComponent(`${path}${search}`)}`;
}
