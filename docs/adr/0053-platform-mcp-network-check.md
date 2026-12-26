# 0053. Platform MCP sits behind Cloudflare Access with mutual TLS

Status: Accepted
Date: 2026-12-26
Extends 0055.

## Context
The platform MCP server reads across businesses, so a passkey sign-in (ADR 0055) is not enough on its own: the server must not answer the open internet. AI clients can send a token and, some of them, present a client certificate. They cannot sign each request with RFC 9421.

## Decision
- **Edge.** The hostname is a Cloudflare Access application with one Service Auth policy that requires a client certificate from our own CA (a paid Zero Trust plan). The certificate key is a file on the operator's machine. The hardware-backed check is the passkey.
- **Path.** Requests reach the server through a Cloudflare Tunnel only.
- **Server check.** `apps/mcp-platform` verifies `Cf-Access-Jwt-Assertion` on every request, discovery included, before anything else: RS256 only, keys from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, issuer the team domain, audience the application's AUD tag, `exp` required. A missing or invalid assertion is 404 with no body. A key that cannot be downloaded or found in the last good set is 503. The token and its claims are not logged.
- **No switch.** Production refuses to boot without `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`, and no flag turns the check off. Development and test run without it when both are unset.
- **No request signing.** RFC 9421 (as devices use) would need a custom signer in every MCP client. Mutual TLS proves possession of a key without changing the client's protocol.

## Limits
- The check proves that Access let the request through for this application, not that a certificate was presented. Any other Allow or Bypass policy on the application defeats it.
- A certificate key in a file can be copied. The passkey sign-in and the platform-admin role still apply.
- Access does not check a revocation list for us. Revoking means removing the certificate's Common Name from the policy (`docs/runbooks/platform-mcp-access.md`).
- Keys are cached for 10 minutes. During an outage of the keys endpoint the last good set keeps verifying, for as long as the process runs, and each request first waits for the download to fail (at most 5 s). A new `kid` is looked up at most every 30 s.

## Not verified
Gate before launch: the staging smoke test in the runbook. Official Cloudflare documentation does not settle:
- **Tunnel.** Whether a certificate policy works for a hostname served through a Tunnel. The mutual TLS page does not mention Tunnel.
- **The assertion.** Whether Access sends this header for a request authorised only by a certificate, and with which claims. The mutual TLS page shows that such a request receives the `CF_Authorization` cookie, but the token page lists payloads for identity and service-token logins only. The server therefore requires no claim beyond `iss`, `aud` and `exp`.

## Sources
Read 2026-12-26, under `https://developers.cloudflare.com/cloudflare-one/access-controls/`:
- `service-credentials/mutual-tls-authentication/` (plans, policy, CA, revocation)
- `applications/http-apps/authorization-cookie/validating-json/` (header, keys, `iss`, `aud`, rotation every 6 weeks with 7 days overlap)
- `applications/http-apps/authorization-cookie/application-token/` (claims)

## Consequences
- Operators need a client that can present a client certificate.
- A CA key to keep offline, and certificates to renew yearly.
- The server needs outbound HTTPS to the team domain.
