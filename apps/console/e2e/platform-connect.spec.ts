import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page, Route } from "@playwright/test";

/** The platform MCP connect pages (ADR 0055): a mocked API and the browser's own virtual passkey device. */

const QUERY =
  "client_id=wise-biz-platform-mcp&redirect_uri=http%3A%2F%2F127.0.0.1%3A8976%2Fcallback";
const SIGNED = `?${QUERY}&scope=offline_access&state=a%20b&exp=1&sig=a%2Bb%3D`;
const CALLBACK = "http://127.0.0.1:8976/callback";
const SESSION = "0190a000-0000-7000-8000-000000000001";
const CHALLENGE = "dGVzdC1jaGFsbGVuZ2UtMDEyMzQ1Njc4OQ";

interface State {
  signedIn: boolean;
  permit: boolean;
  /** Status of the next continue or consent answer. */
  oauth: number;
  calls: { path: string; body: unknown }[];
}

async function setUp(page: Page, start: Partial<State> = {}): Promise<State> {
  const state: State = { signedIn: true, permit: false, oauth: 200, calls: [], ...start };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.route(`${CALLBACK}**`, (route) => route.fulfill({ body: "You can close this tab." }));
  await page.route("**/v1/**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (req.method() === "POST")
      state.calls.push({ path, body: JSON.parse(req.postData() ?? "null") as unknown });
    if (path === "/v1/auth/get-session")
      return json(
        200,
        state.signedIn
          ? {
              session: { id: SESSION, activeTenantId: null },
              user: { id: "u1", email: "admin@example.test", name: "Admin" },
            }
          : null,
      );
    if (path === "/v1/auth/passkey/generate-register-options") {
      if (!state.permit)
        return json(403, { code: "PASSKEY_PERMIT_REQUIRED", message: "No.", sessionId: SESSION });
      return json(200, {
        challenge: CHALLENGE,
        rp: { id: "localhost", name: "wise-biz" },
        user: { id: "dTE", name: "admin@example.test", displayName: "Admin" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      });
    }
    if (path === "/v1/auth/passkey/verify-registration") return json(200, { id: "pk1" });
    if (path === "/v1/auth/passkey/generate-authenticate-options")
      return json(200, { challenge: CHALLENGE, rpId: "localhost", userVerification: "required" });
    if (path === "/v1/auth/passkey/verify-authentication") {
      state.signedIn = true;
      return json(200, { session: { id: SESSION } });
    }
    if (path === "/v1/platform-auth/oauth2/continue")
      return state.oauth === 200
        ? json(200, { redirect: true, url: `/connect/platform/consent${SIGNED}` })
        : json(state.oauth, {});
    if (path === "/v1/platform-auth/oauth2/consent")
      return state.oauth === 200
        ? json(200, { redirect: true, url: `${CALLBACK}?code=c1` })
        : json(state.oauth, {});
    return json(404, { status: 404, title: "Not found" });
  });
  return state;
}

async function accessible(page: Page): Promise<void> {
  const axe = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag22aa"]);
  expect((await axe.analyze()).violations).toEqual([]);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}

const paths = (state: State) => state.calls.map((c) => c.path);

test("enrols with a permit, signs in with the passkey, then allows", async ({ page }) => {
  const state = await setUp(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/connect/platform/passkey${SIGNED}`);
  await expect(page.getByText("admin@example.test")).toBeVisible();

  // No permit yet: the page shows the session id to read to the operator.
  const add = page.getByRole("button", { name: "Add a passkey" });
  await add.click();
  await expect(page.getByText(SESSION, { exact: true })).toBeVisible();
  await accessible(page);

  state.permit = true;
  await add.click();
  await expect(page.getByText("Passkey added.")).toBeVisible();
  await expect(page.getByText(SESSION, { exact: true })).toBeHidden();
  // Adding is not signing in: nothing continues on its own.
  expect(paths(state)).toEqual(["/v1/auth/passkey/verify-registration"]);

  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page.getByRole("heading", { name: "Allow platform access?" })).toBeVisible();
  // The signed query goes back byte for byte, to the platform issuer only.
  expect(state.calls.at(-1)).toEqual({
    path: "/v1/platform-auth/oauth2/continue",
    body: { postLogin: true, oauth_query: SIGNED.slice(1) },
  });

  await expect(page.getByText("admin@example.test")).toBeVisible();
  await expect(page.getByText("127.0.0.1:8976")).toBeVisible();
  await expect(page.getByText("every business")).toBeVisible();
  await accessible(page);
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await page.waitForURL(`${CALLBACK}?code=c1`);
  expect(state.calls.at(-1)).toEqual({
    path: "/v1/platform-auth/oauth2/consent",
    body: { accept: true, oauth_query: SIGNED.slice(1) },
  });
  expect(paths(state).filter((p) => p.startsWith("/v1/auth/oauth2"))).toEqual([]);
});

test("deny sends the refusal", async ({ page }) => {
  const state = await setUp(page);
  await page.goto(`/connect/platform/consent${SIGNED}`);
  await page.getByRole("button", { name: "Deny" }).click();
  await page.waitForURL(`${CALLBACK}**`);
  expect(state.calls).toEqual([
    {
      path: "/v1/platform-auth/oauth2/consent",
      body: { accept: false, oauth_query: SIGNED.slice(1) },
    },
  ]);
});

test("a signed-out admin can go through password sign-in and return", async ({ page }) => {
  await setUp(page, { signedIn: false });
  await page.goto(`/connect/platform/passkey${SIGNED}`);
  await expect(page.getByRole("button", { name: "Add a passkey" })).toBeHidden();
  await page.getByRole("link", { name: "Sign in with your password" }).click();
  await page.waitForURL("**/sign-in?next=*");
  expect(new URL(page.url()).searchParams.get("next")).toBe(`/connect/platform/passkey${SIGNED}`);
});

test("a refused request says to start again, and signed-out consent goes to the passkey page", async ({
  page,
}) => {
  const state = await setUp(page, { oauth: 404 });
  await page.goto(`/connect/platform/consent${SIGNED}`);
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(page.getByText("Start the connection again")).toBeVisible();

  state.signedIn = false;
  await page.goto(`/connect/platform/consent${SIGNED}`);
  await page.waitForURL("**/connect/platform/passkey?*");
  expect(new URL(page.url()).search).toBe(SIGNED);
});

test("the platform console's passkey prompt returns there, and never to another site", async ({
  page,
}) => {
  const state = await setUp(page, { permit: true });
  await page.route(
    (url) => url.pathname === "/platform",
    (route) => route.fulfill({ body: "Platform console" }),
  );
  await page.goto("/connect/platform/passkey?next=/platform");
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.getByText("Passkey added.")).toBeVisible();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await page.waitForURL((url) => url.pathname === "/platform");
  await expect(page.getByText("Platform console")).toBeVisible();
  expect(paths(state)).not.toContain("/v1/platform-auth/oauth2/continue");

  await page.goto("/connect/platform/passkey?next=//evil.example");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/connect"));
  expect(new URL(page.url()).hostname).toBe("localhost");
});
