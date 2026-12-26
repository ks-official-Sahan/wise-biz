/** Helpers of the MCP connect pages (ADR 0049, 0055). The query string is signed by the API: never rebuild it. */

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

/** What consent really grants: the member's whole role, not the OIDC scopes (ADR 0049: scopes are not enforced). */
export function accessWarning(business: string): { access: string; trust: string } {
  return {
    access:
      `This client will be able to read and change ${business}'s data as you, with all of your permissions. ` +
      "That can include staff roles, prices, stock and devices.",
    trust: "Only allow a client you trust. If you did not start this connection, choose Deny.",
  };
}

/** Where the answer is sent: the host, or the whole URI (scheme included) when there is no host. */
export function redirectDestination(uri: string | null): string | null {
  if (uri === null || uri === "") return null;
  const host = URL.parse(uri)?.host ?? "";
  return host === "" ? uri : host;
}

/** A platform request that expired, was refused, or belongs to an account without access: the API says 404 to all. */
export const RESTART =
  "That did not work. Start the connection again from your AI client. If it keeps failing, this account may not have platform access.";

export function signInHref(path: `/connect/${string}`, search: string): `/sign-in?next=${string}` {
  return `/sign-in?next=${encodeURIComponent(`${path}${search}`)}`;
}
