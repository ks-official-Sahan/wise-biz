import { randomBytes } from "node:crypto";

/** Test-only HTTP client for the API (Node fetch, no dependencies). Mirrors scripts/stack-smoke.mts. */
export const API_BASE = (process.env.API_URL ?? "http://localhost:3001").replace(/\/+$/, "");
export const DEMO_TENANT_ID = "0190c000-0000-7000-8000-00000000de01";
export const OWNER_EMAIL = "owner@demo.wise-biz.local";

const ORIGIN = "http://localhost:3000";
const SESSION_COOKIE = "__Host-wb_session";

/** RFC 9562 UUIDv7: 48-bit millisecond clock, then random bits. Same shape the API validates. */
export function uuidv7(): string {
  const bytes = randomBytes(16);
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const h = bytes.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

interface SendOpts {
  readonly body?: unknown;
  readonly cookie?: string;
}

/** Sends one request. Every non-GET carries a fresh Idempotency-Key (the API requires it on command routes). */
export async function send(
  method: "GET" | "POST" | "PUT",
  path: string,
  opts: SendOpts = {},
): Promise<Reply> {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (opts.cookie !== undefined) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET") headers["idempotency-key"] = uuidv7();
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    redirect: "manual",
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  return { status: res.status, headers: res.headers, body: parseJson(await res.text()) };
}

function parseJson(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Throws with the method, path, status and the API error code when the status is not allowed. */
export function expectStatus(label: string, reply: Reply, ...allowed: number[]): void {
  if (allowed.includes(reply.status)) return;
  const code = (reply.body as { code?: string } | null)?.code;
  throw new Error(
    `${label}: expected ${allowed.join("/")}, got HTTP ${String(reply.status)}${code === undefined ? "" : ` ${code}`}`,
  );
}

/** Signs the demo owner in. The password comes only from DEMO_PASSWORD and is never logged. Returns the cookie header. */
export async function signInDemoOwner(): Promise<string> {
  const password = process.env.DEMO_PASSWORD;
  if (password === undefined || password === "")
    throw new Error("DEMO_PASSWORD is not set; the e2e reads the demo owner password from it");
  const reply = await send("POST", "/v1/auth/sign-in/email", {
    body: { email: OWNER_EMAIL, password },
  });
  expectStatus("sign-in", reply, 200);
  const set = reply.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (set === undefined) throw new Error("sign-in: no session cookie in the reply");
  return set.split(";")[0] ?? "";
}

/** Makes the demo tenant the active one for the session. */
export async function switchToDemoTenant(cookie: string): Promise<void> {
  const reply = await send("POST", "/v1/tenancy/switch", {
    cookie,
    body: { tenantId: DEMO_TENANT_ID },
  });
  expectStatus("tenancy switch", reply, 204);
}
