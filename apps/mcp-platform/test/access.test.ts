import { createServer } from "node:http";

import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAccessGate } from "../src/access.ts";
import { createPlatformMcp } from "../src/app.ts";
import { createLogger } from "../src/logger.ts";

import type { PlatformMcpDeps } from "../src/app.ts";
import type { CryptoKey, JWK } from "jose";
import type { AddressInfo } from "node:net";

const AUD = "test-access-audience-tag";
const MARKER = "marker-claim-value-that-must-not-be-logged";
const RESOURCE = "http://localhost:3200/mcp";
const METADATA = "http://localhost:3200/.well-known/oauth-protected-resource/mcp";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map((close) => close()));
});

interface Signer {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

async function signer(kid: string): Promise<Signer> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256" } };
}

/** The team's certs endpoint. `status` other than 200 and `down()` stand for an outage. */
async function team(...signers: Signer[]) {
  const state = { keys: signers.map((s) => s.jwk), status: 200, hits: 0 };
  const server = createServer((req, res) => {
    state.hits += 1;
    const found = req.url === "/cdn-cgi/access/certs" ? state.status : 404;
    res.writeHead(found, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ keys: state.keys }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const domain = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const down = () =>
    new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  cleanups.push(down);
  const lines: string[] = [];
  const logger = createLogger("trace", { write: (line: string) => void lines.push(line) });
  const gate = createAccessGate({ teamDomain: domain, audience: AUD, logger });
  return { state, domain, down, gate, log: () => lines.join("") };
}

interface Claims {
  iss?: string;
  aud?: string;
  /** Seconds from now; null leaves `exp` out. */
  exp?: number | null;
}

async function token(key: Signer, domain: string, claims: Claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({ type: "app", common_name: MARKER })
    .setProtectedHeader({ alg: "RS256", kid: key.kid })
    .setIssuer(claims.iss ?? domain)
    .setAudience([claims.aud ?? AUD])
    .setIssuedAt(now);
  if (claims.exp !== null) jwt.setExpirationTime(now + (claims.exp ?? 300));
  return jwt.sign(key.privateKey);
}

const request = (jwt?: string, url = RESOURCE) =>
  new Request(url, {
    ...(jwt !== undefined && { headers: { "cf-access-jwt-assertion": jwt } }),
  });

async function status(gate: (req: Request) => Promise<Response | null>, jwt?: string) {
  const res = await gate(request(jwt));
  if (res === null) return "passed";
  expect(await res.text()).toBe("");
  return res.status;
}

/** The token and its payload segment appear nowhere in the log. */
function expectUnlogged(log: string, ...jwts: string[]) {
  expect(log).not.toContain(MARKER);
  for (const jwt of jwts) {
    expect(log).not.toContain(jwt);
    const payload = jwt.split(".")[1];
    if (payload) expect(log).not.toContain(payload);
  }
}

describe("Cloudflare Access gate", () => {
  it("passes a request with a valid assertion", async () => {
    const key = await signer("k1");
    const t = await team(key);
    expect(await status(t.gate, await token(key, t.domain))).toBe("passed");
  });

  it("answers 404 without the header, and fetches nothing", async () => {
    const t = await team(await signer("k1"));
    expect(await status(t.gate)).toBe(404);
    expect(await status(t.gate, "")).toBe(404);
    expect(t.state.hits).toBe(0);
  });

  it.each<[string, Claims]>([
    ["wrong audience", { aud: "another-application" }],
    ["wrong issuer", { iss: "https://other.cloudflareaccess.com" }],
    ["expired", { exp: -120 }],
    ["no expiry", { exp: null }],
  ])("answers 404 to a token with %s", async (_name, claims) => {
    const key = await signer("k1");
    const t = await team(key);
    const jwt = await token(key, t.domain, claims);
    expect(await status(t.gate, jwt)).toBe(404);
    expectUnlogged(t.log(), jwt);
  });

  it("answers 404 to another key's signature and to text that is no token", async () => {
    const t = await team(await signer("k1"));
    const forged = await token(await signer("k1"), t.domain);
    expect(await status(t.gate, forged)).toBe(404);
    expect(await status(t.gate, "not-a-token")).toBe(404);
    expectUnlogged(t.log(), forged, "not-a-token");
  });

  it("answers 404 to alg none and HS256 without fetching keys, even when they are unavailable", async () => {
    const key = await signer("k1");
    const t = await team(key);
    const claims = { iss: t.domain, aud: AUD, exp: Math.floor(Date.now() / 1000) + 300 };
    const none = new UnsecuredJWT({ ...claims, common_name: MARKER }).encode();
    const hmac = await new SignJWT({ ...claims, common_name: MARKER })
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      // The public key as an HMAC secret: the classic algorithm confusion.
      .sign(new TextEncoder().encode(JSON.stringify(key.jwk)));
    await t.down();
    expect(await status(t.gate, none)).toBe(404);
    expect(await status(t.gate, hmac)).toBe(404);
    expect(t.state.hits).toBe(0);
    expectUnlogged(t.log(), none, hmac);
  });

  it("refetches the keys for an unknown kid after a rotation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [old, next] = await Promise.all([signer("k1"), signer("k2")]);
    const t = await team(old);
    expect(await status(t.gate, await token(old, t.domain))).toBe("passed");
    t.state.keys = [next.jwk];
    // Past the pause between two downloads.
    vi.advanceTimersByTime(31_000);
    expect(await status(t.gate, await token(next, t.domain))).toBe("passed");
    expect(t.state.hits).toBe(2);
  });

  it("answers 404 to a kid the team does not publish, downloading again only after the pause", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [known, stranger] = await Promise.all([signer("k1"), signer("k9")]);
    const t = await team(known);
    expect(await status(t.gate, await token(known, t.domain))).toBe("passed");
    expect(await status(t.gate, await token(stranger, t.domain))).toBe(404);
    expect(t.state.hits).toBe(1);
    vi.advanceTimersByTime(31_000);
    expect(await status(t.gate, await token(stranger, t.domain))).toBe(404);
    expect(t.state.hits).toBe(2);
  });

  it.each<[string, (t: Awaited<ReturnType<typeof team>>) => Promise<void>]>([
    ["refuses the connection", (t) => t.down()],
    [
      "answers 500",
      (t) => {
        t.state.status = 500;
        return Promise.resolve();
      },
    ],
    [
      "answers with no key set",
      (t) => {
        t.state.keys = "nonsense" as unknown as JWK[];
        return Promise.resolve();
      },
    ],
  ])("answers 503 when the key endpoint %s and nothing is cached", async (_name, breakIt) => {
    const key = await signer("k1");
    const t = await team(key);
    await breakIt(t);
    const jwt = await token(key, t.domain);
    expect(await status(t.gate, jwt)).toBe(503);
    expectUnlogged(t.log(), jwt);
  });

  it("keeps using cached keys while the endpoint is down, but cannot judge a new kid", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [known, unknown] = await Promise.all([signer("k1"), signer("k2")]);
    const t = await team(known);
    expect(await status(t.gate, await token(known, t.domain))).toBe("passed");
    await t.down();
    // Older than the cache age, so a download is attempted and fails.
    vi.advanceTimersByTime(11 * 60_000);
    expect(await status(t.gate, await token(known, t.domain))).toBe("passed");
    expect(await status(t.gate, await token(known, t.domain, { aud: "other" }))).toBe(404);
    const jwt = await token(unknown, t.domain);
    expect(await status(t.gate, jwt)).toBe(503);
    expectUnlogged(t.log(), jwt);
  });

  it("runs before the metadata document and before authentication", async () => {
    const key = await signer("k1");
    const t = await team(key);
    const find = vi.fn();
    const app = createPlatformMcp({
      resource: RESOURCE,
      issuer: "http://localhost:3000/v1/platform-auth",
      jwksUrl: "http://127.0.0.1:1/jwks",
      networkGate: t.gate,
      grants: { find },
      admins: { isPlatformAdmin: vi.fn() },
      pool: {} as PlatformMcpDeps["pool"],
      redis: undefined,
      clock: { now: Date.now },
      auditHashKey: "test-audit-hash-key-0123456789abcdef",
      logger: { error: vi.fn() },
    });
    for (const url of [METADATA, RESOURCE, "http://localhost:3200/elsewhere"]) {
      expect((await app(request(undefined, url))).status).toBe(404);
    }
    const bearer = new Request(RESOURCE, { headers: { authorization: "Bearer x.y.z" } });
    expect((await app(bearer)).status).toBe(404);
    expect(find).not.toHaveBeenCalled();

    const jwt = await token(key, t.domain);
    expect((await app(request(jwt, METADATA))).status).toBe(200);
    // Past the gate, the server's own check still applies.
    expect((await app(request(jwt))).status).toBe(401);
  });
});
