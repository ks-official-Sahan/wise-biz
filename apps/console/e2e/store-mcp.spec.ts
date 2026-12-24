import { randomBytes } from "node:crypto";

import AxeBuilder from "@axe-core/playwright";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test } from "@playwright/test";

import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import type { APIRequestContext, Page } from "@playwright/test";

/** A real MCP client through sign-in, business picker, consent and tools/list (ADR 0049). */
test.skip(
  process.env.E2E_FULL !== "1",
  "Set E2E_FULL=1 with the API, Store MCP and compose stack.",
);

const MAILPIT = process.env.MAILPIT_URL ?? "http://127.0.0.1:8025";
// The same value the API and apps/mcp-store run with: the public URL, proxied by the console.
const MCP_URL = process.env.STORE_MCP_URL ?? "http://localhost:3000/mcp";
// Nothing listens here: the browser's navigation to it is caught by page.route.
const CALLBACK = "http://127.0.0.1:8976/callback";
const SHOTS = process.env.E2E_SHOTS_DIR;

const run = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
const owner = {
  email: `mcp-${run}@example.test`,
  password: `Pw-${randomBytes(12).toString("hex")}`,
};
const FIRST = `Kandy Grocer ${run}`;
const SECOND = `Galle Bakery ${run}`;

const uuidv7 = (): string => {
  const hex = Date.now().toString(16).padStart(12, "0") + randomBytes(10).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** Signs up, verifies the email and creates two businesses, all through the public API. */
async function seedOwner(request: APIRequestContext, origin: string): Promise<{ second: string }> {
  const headers = { origin };
  const post = async (path: string, data: unknown) => {
    const res = await request.post(path, {
      data,
      headers: { ...headers, "idempotency-key": uuidv7() },
    });
    expect(res.ok(), `${path} ${String(res.status())}`).toBe(true);
  };
  await post("/v1/auth/sign-up/email", { name: "Mcp Owner", ...owner });
  let link: string | undefined;
  await expect
    .poll(
      async () => {
        const search = await request.get(`${MAILPIT}/api/v1/search`, {
          params: { query: `to:"${owner.email}"` },
        });
        const { messages } = (await search.json()) as { messages: { ID: string }[] };
        const id = messages[0]?.ID;
        if (id === undefined) return false;
        const mail = await request.get(`${MAILPIT}/api/v1/message/${id}`);
        link = /https?:\/\/\S+/.exec(((await mail.json()) as { Text: string }).Text)?.[0];
        return link !== undefined;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  await request.get(link ?? "");
  await post("/v1/auth/sign-in/email", owner);
  const second = uuidv7();
  for (const [tenantId, name] of [
    [uuidv7(), FIRST],
    [second, SECOND],
  ]) {
    await post("/v1/tenancy/tenants", {
      tenantId,
      name,
      branch: {
        name: "Main",
        kind: "store",
        timezone: "Asia/Colombo",
        currency: "LKR",
        taxRegion: "LK",
      },
    });
  }
  return { second };
}

/** The SDK's OAuth client, kept in memory: what a desktop AI client stores on disk. */
function mcpClient() {
  const state = {
    authorizationUrl: undefined as URL | undefined,
    info: undefined as
      Parameters<NonNullable<OAuthClientProvider["saveClientInformation"]>>[0] | undefined,
    tokens: undefined as Parameters<OAuthClientProvider["saveTokens"]>[0] | undefined,
    verifier: "",
  };
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: {
      client_name: "Shop Helper",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    },
    clientInformation: () => state.info,
    saveClientInformation: (info) => void (state.info = info),
    tokens: () => state.tokens,
    saveTokens: (tokens) => void (state.tokens = tokens),
    redirectToAuthorization: (url) => void (state.authorizationUrl = url),
    saveCodeVerifier: (verifier) => void (state.verifier = verifier),
    codeVerifier: () => state.verifier,
  };
  // Every request of the SDK, so the test can tell which discovery document it really used.
  const seen: string[] = [];
  const recording: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    seen.push(`${String(res.status)} ${new Request(input, init).url}`);
    return res;
  };
  const transport = () =>
    new StreamableHTTPClientTransport(new URL(MCP_URL), {
      authProvider: provider,
      fetch: recording,
    });
  return { state, transport, seen };
}

/** Connects without a token: the SDK discovers, registers and asks for a browser. */
async function authorizationUrl(mcp: ReturnType<typeof mcpClient>): Promise<string> {
  mcp.state.authorizationUrl = undefined;
  const client = new Client({ name: "e2e", version: "1" });
  await expect(client.connect(mcp.transport())).rejects.toThrow();
  const url = mcp.state.authorizationUrl as URL | undefined;
  expect(url).toBeDefined();
  return String(url);
}

async function answer(page: Page, button: "Allow" | "Deny"): Promise<URLSearchParams> {
  await page.getByRole("button", { name: button, exact: true }).click();
  // Wait until the callback has loaded: the next goto would otherwise race this navigation.
  await page.waitForURL((url) => url.href.startsWith(CALLBACK));
  return new URL(page.url()).searchParams;
}

async function check(page: Page, name: string): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
    .analyze();
  expect(result.violations).toEqual([]);
  if (SHOTS === undefined) return;
  const before = page.viewportSize();
  // Under `next dev` the CSP leaves the dev overlay unstyled, which widens the page.
  await page.evaluate(() => document.querySelector("nextjs-portal")?.remove());
  for (const width of [390, 834, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: `${SHOTS}/${name}-${String(width)}.png`, fullPage: true });
  }
  if (before) await page.setViewportSize(before);
}

test("an owner connects an AI client to one business, and deny connects nothing", async ({
  page,
  playwright,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const origin = new URL(baseURL ?? "").origin;
  const seeding = await playwright.request.newContext({ baseURL: origin });
  const { second } = await seedOwner(seeding, origin);
  await seeding.dispose();
  await page.route(`${CALLBACK}**`, (route) => route.fulfill({ body: "You can close this tab." }));
  const mcp = mcpClient();

  // Signed out: authorize, sign in, come back to the picker.
  await page.goto(await authorizationUrl(mcp));
  await expect(page).toHaveURL(/\/sign-in\?next=/);
  await expect(async () => {
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password").fill(owner.password);
    await expect(page.getByLabel("Email")).toHaveValue(owner.email, { timeout: 1_000 });
  }).toPass();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Choose a business" })).toBeVisible();
  await check(page, "picker");
  await page.getByRole("radio", { name: SECOND }).check();
  await page.getByRole("button", { name: "Continue" }).click();

  // Consent names the business, the client and the scopes. Deny first.
  await expect(page.getByRole("heading", { name: "Allow this connection?" })).toBeVisible();
  await expect(page.getByText(SECOND, { exact: true })).toBeVisible();
  await expect(page.getByText("Shop Helper", { exact: true })).toBeVisible();
  await expect(page.getByText("Confirm who you are")).toBeVisible();
  await check(page, "consent");
  const denied = await answer(page, "Deny");
  expect(denied.get("error")).toBe("access_denied");
  expect(denied.has("code")).toBe(false);
  expect(mcp.state.tokens).toBeUndefined();

  // Nothing was remembered: the next authorize asks again. Then allow.
  await page.goto(await authorizationUrl(mcp));
  await expect(page.getByRole("heading", { name: "Allow this connection?" })).toBeVisible();
  const allowed = await answer(page, "Allow");
  expect(allowed.has("code")).toBe(true);
  await mcp.transport().finishAuth(allowed);

  const claims = JSON.parse(
    Buffer.from(mcp.state.tokens?.access_token.split(".")[1] ?? "", "base64url").toString(),
  ) as { tenant_id?: string };
  expect(claims.tenant_id).toBe(second);

  const client = new Client({ name: "e2e", version: "1" });
  await client.connect(mcp.transport());
  expect((await client.listTools()).tools).toEqual([]);
  await client.close();

  // The root documents, not the OpenID fallback under /v1/auth.
  expect(mcp.seen).toContain(`200 ${origin}/.well-known/oauth-authorization-server/v1/auth`);
  expect(mcp.seen).toContain(`200 ${origin}/.well-known/oauth-protected-resource/mcp`);
  expect(mcp.seen.filter((line) => line.includes("openid-configuration"))).toEqual([]);
});
