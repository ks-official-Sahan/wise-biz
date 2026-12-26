# Platform MCP behind Cloudflare Access

Puts `apps/mcp-platform` behind a client certificate and a Cloudflare Tunnel (ADR 0053). Do it on **staging first**. Do not launch until every check in step 7 passes.

You need: a Cloudflare account with a paid Zero Trust plan (the Free plan has no mutual TLS), a domain active in that account, a server, and `openssl` on your own computer. Below, `platform.example.com` stands for your hostname.

Dashboard names change. If a menu is not where this says, search the Cloudflare docs for the step's title.

## 1. Create your own certificate authority (once)

On a trusted computer, in an empty folder:

```bash
openssl req -x509 -newkey rsa:4096 -sha256 -days 1095 -keyout ca.key -out ca.pem \
  -subj "/CN=wise-biz platform MCP CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign"
```

It asks for a passphrase. Use a long one and keep it in the password manager. `ca.key` can create access for anyone: keep it offline (an encrypted USB stick), never on a server, never in the repository. `ca.pem` is public.

## 2. Create a certificate for one person and one computer

Give every certificate its own name, and never reuse a name. The name is how you revoke it.

```bash
NAME=platform-alex-laptop-2026
openssl req -newkey rsa:2048 -nodes -keyout $NAME.key -out $NAME.csr -subj "/CN=$NAME"
printf 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n' > client.ext
openssl x509 -req -sha256 -days 365 -in $NAME.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -extfile client.ext -out $NAME.pem
openssl verify -CAfile ca.pem $NAME.pem   # must print: OK
chmod 600 $NAME.key
```

Move `$NAME.pem` and `$NAME.key` to that person's computer over a safe channel (not email or chat), then delete other copies. Write down the name, owner and expiry date. Set a reminder one month before expiry.

## 3. Set up Cloudflare Access

Do this before step 4, so the hostname is never public without a policy.

1. **Zero Trust > Access controls > Service credentials > Mutual TLS**: add a certificate, paste `ca.pem`, and add `platform.example.com` under **Associated hostnames**.
2. **Zero Trust > Access controls > Applications**: create a **Self-hosted** application with the public hostname `platform.example.com` and no path. Set the shortest session duration on offer.
3. Give it **one** policy: action **Service Auth**, **Include** the selector **Common Name** with the certificate's name. Add one Include rule per certificate. Do not use **Valid Certificate**: it accepts every certificate the CA ever signed.
4. Add **no other policy**, above all no Allow or Bypass. The server cannot tell which policy let a request in.
5. Optional, if your operators have fixed addresses: add a **Require** rule with their IP ranges.
6. Copy the **Application Audience (AUD) Tag** (Edit the application, **Additional settings**). Note your team domain, `https://<team>.cloudflareaccess.com`.

## 4. Create the Tunnel

1. **Networking > Tunnels > Create a tunnel**. Run the install command it shows on the server that will run the MCP server. Wait for **Healthy**.
2. Open the tunnel, **Routes > Add route > Published application**. Hostname `platform.example.com`, service URL `http://localhost:3004`.
3. In the route's Access settings, turn on **Protect with Access** and choose this application. The connector then checks the assertion as well.

## 5. Let nothing else reach the server

The server listens on every network interface, so the machine must block it:

- Allow no inbound connection to port 3004 in the host firewall and the cloud provider's firewall. The Tunnel needs no inbound port at all (it connects outward, port 7844).
- Do not publish the port from a container, and add no nginx route or DNS record that points at it.
- If `cloudflared` runs in its own container, share a private network with the server and use the server's name as the service URL.

## 6. Start the server

First follow `deployment.md`, "Release that adds `wb_platform_mcp`". Then set, in the server's secret store:

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` (also on staging) |
| `CF_ACCESS_TEAM_DOMAIN` | `https://<team>.cloudflareaccess.com`, no slash at the end |
| `CF_ACCESS_AUD` | the AUD tag from step 3 |
| `PLATFORM_MCP_URL` | `https://platform.example.com/mcp` (set the same value on the API) |
| `AUTH_URL` | the same value as on the API |
| `AUTH_INTERNAL_URL` | the API's address inside the network |
| `DATABASE_PLATFORM_MCP_URL`, `REDIS_URL`, `MCP_AUDIT_HASH_KEY` | as for the other services |
| `PLATFORM_MCP_PORT` | `3004` |

The server needs outbound HTTPS to the team domain. Start it with `pnpm -F @wise-biz/mcp-platform start`. It refuses to start if a required value is missing and names it.

## 7. Smoke test (the launch gate)

```bash
P=https://platform.example.com/.well-known/oauth-protected-resource/mcp
```

| Check | Command | Must show |
|---|---|---|
| With certificate | `curl -i --cert $NAME.pem --key $NAME.key $P` | `200` and JSON |
| With certificate, MCP endpoint | `curl -i --cert $NAME.pem --key $NAME.key https://platform.example.com/mcp` | `401` (sign-in needed) |
| Without certificate | `curl -i $P` | `403` from Cloudflare |
| Server directly, no header (run on the server) | `curl -i http://localhost:3004/.well-known/oauth-protected-resource/mcp` | `404` |
| Server directly, forged header (on the server) | same, plus `-H "Cf-Access-Jwt-Assertion: forged"` | `404` |
| Port from outside (another computer) | `curl -m 10 http://<server address>:3004/` | no connection |
| Revocation | see below | `403` both times |

**Revocation check.** With a spare certificate added to the policy, keep its session cookie, revoke it (step 9), then try both the certificate and the cookie:

```bash
curl -s -o /dev/null -c spare.cookies --cert spare.pem --key spare.key $P
# do step 9 for the spare certificate, then:
curl -i --cert spare.pem --key spare.key $P   # must show 403
curl -i -b spare.cookies $P                    # must show 403
rm spare.cookies
```

If either still shows `200`, do not launch.

If the first check fails, the two points ADR 0053 lists as unverified are the suspects. Read the server log:

- `access assertion refused` with a reason: the header arrived but failed. Check the team domain and AUD tag.
- `access keys unavailable` (503): the server cannot download the keys.
- Nothing logged and `404`: Access let the request through without the header. **Stop. Do not launch**, and do not weaken the check; record the result and reopen ADR 0053.

Also connect with the real AI client and call a tool: this check must pass too. Claude Code reads `CLAUDE_CODE_CLIENT_CERT` and `CLAUDE_CODE_CLIENT_KEY` (`https://code.claude.com/docs/en/network-config`). Its documentation says they apply to MCP sign-in requests; that it also presents the certificate on MCP tool traffic is not confirmed. Sign-in also needs the console pages listed in ADR 0055, which do not exist yet.

## 8. Renew a certificate

Repeat step 2 with a new name, add a Common Name rule for it, move the person to it, test, then revoke the old one (step 9).

## 9. Revoke a certificate (lost laptop, person leaves)

Cloudflare does not check a revocation list for you. Removing the name is what revokes.

1. Edit the Access application's policy and delete the Include rule with that Common Name. Save.
2. On the same application, choose **Revoke existing tokens**, to end sessions already issued (step 7 checks that this works for certificate sessions).
3. Test that the old certificate now gets `403`.
4. If the person should lose platform access too: remove the platform-admin role (`scripts/platform-admin.mts`). It takes effect on the next request.

## 10. The CA key is lost or exposed

Create a new CA (step 1) and new certificates, add the new `ca.pem` under Mutual TLS, move everyone over, then delete the old CA there. If it was exposed, delete the old CA first and accept the outage. To cut all access at once, stop the server.
