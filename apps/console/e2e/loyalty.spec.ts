import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page, Route } from "@playwright/test";

/**
 * Loyalty against a mocked API (no database). The mock keeps a small in-memory state per test. Phone and email are not
 * used here; ids are placeholder UUIDv7s.
 */

test.describe.configure({ mode: "serial" });

const uuid = (n: number): string => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NOW = "2026-11-11T09:00:00.000Z";

interface Call {
  method: string;
  path: string;
  query: string;
  body: unknown;
  key: string | undefined;
  ifMatch: string | undefined;
}

interface MockState {
  settings: Record<string, unknown>;
  tiers: {
    id: string;
    name: string;
    rank: number;
    minLifetimePoints: number;
    multiplierBps: number;
  }[];
  rewards: {
    id: string;
    name: string;
    costPoints: number;
    valueMinor: number;
    currency: string;
    active: boolean;
    version: number;
  }[];
  flagged: {
    id: string;
    saleId: string;
    customerId: string | null;
    points: number;
    valueMinor: number;
    mode: string;
    flags: string[];
    resolvedAt: string | null;
  }[];
}

const CONFIGURED = {
  enabled: true,
  currency: "LKR",
  earnMinorPerPoint: 100,
  pointValueMinor: 1,
  expiryMonths: 12,
  offlineCapBps: 5000,
  offlineCapMaxMinor: null,
  pendingTtlMinutes: 1440,
  operatorPointsEnabled: false,
  operatorMinorPerPoint: 100,
  upsellLineThreshold: 5,
  upsellBonusPoints: 0,
  lowVoidBonusPoints: 0,
  lowVoidMaxBps: 200,
  version: 3,
};

function initialState(): MockState {
  return {
    settings: { ...CONFIGURED },
    tiers: [{ id: uuid(40), name: "Silver", rank: 1, minLifetimePoints: 0, multiplierBps: 10000 }],
    rewards: [
      {
        id: uuid(50),
        name: "Coffee",
        costPoints: 100,
        valueMinor: 500,
        currency: "LKR",
        active: true,
        version: 1,
      },
    ],
    flagged: [
      {
        id: uuid(60),
        saleId: uuid(70),
        customerId: null,
        points: 40,
        valueMinor: 40,
        mode: "online",
        flags: ["no_customer"],
        resolvedAt: null,
      },
    ],
  };
}

async function mockApi(page: Page, state: MockState = initialState()): Promise<Call[]> {
  const calls: Call[] = [];

  await page.route("**/v1/**", (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (status: number, b: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    const body: unknown =
      req.postData() === null ? undefined : JSON.parse(req.postData() ?? "null");
    const headers = req.headers();
    calls.push({
      method: req.method(),
      path,
      query: url.search,
      body,
      key: headers["idempotency-key"],
      ifMatch: headers["if-match"],
    });

    if (path === "/v1/auth/get-session")
      return json(200, {
        session: { id: "s1", activeTenantId: "t1" },
        user: { id: "u1", email: "owner@example.test", name: "Owner" },
      });
    if (path === "/v1/tenancy/me/tenants")
      return json(200, {
        tenants: [
          { tenantId: "t1", name: "Shop", membershipId: "m1", onboardedAt: "2026-10-01T00:00:00Z" },
        ],
      });
    if (path === "/v1/tenancy/business")
      return json(200, {
        tenantId: "t1",
        name: "Shop",
        country: "LK",
        currency: "LKR",
        timezone: "Asia/Colombo",
        taxRegion: null,
        onboardedAt: "2026-10-01T00:00:00Z",
      });

    if (path === "/v1/loyalty/settings" && req.method() === "GET") return json(200, state.settings);
    if (path === "/v1/loyalty/settings" && req.method() === "PUT") {
      const expected = `"${String(state.settings.version)}"`;
      if (req.headers()["if-match"] !== expected)
        return json(409, { status: 409, title: "Conflict" });
      state.settings = { ...(body as object), version: Number(state.settings.version) + 1 };
      return json(200, state.settings);
    }

    if (path === "/v1/loyalty/tiers" && req.method() === "GET")
      return json(200, { items: state.tiers });
    if (path === "/v1/loyalty/tiers" && req.method() === "POST") {
      const b = body as Omit<(typeof state.tiers)[number], "id">;
      const tier = { id: uuid(41 + state.tiers.length), ...b };
      state.tiers.push(tier);
      return json(201, tier);
    }

    if (path === "/v1/loyalty/rewards" && req.method() === "GET")
      return json(200, { items: state.rewards });

    if (path === "/v1/loyalty/redemptions" && req.method() === "GET") {
      const items = state.flagged.filter((r) => r.resolvedAt === null);
      return json(200, { items, nextCursor: null });
    }
    const resolve = /^\/v1\/loyalty\/redemptions\/([^/]+)\/resolve$/.exec(path);
    if (resolve !== null && req.method() === "POST") {
      const r = state.flagged.find((x) => x.id === resolve[1]);
      if (r === undefined) return json(404, { status: 404, title: "Not found" });
      r.resolvedAt = NOW;
      return json(200, r);
    }

    return json(404, { status: 404, title: "Not found" });
  });
  return calls;
}

const a11y = async (page: Page) => {
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
    .analyze();
  expect(result.violations).toEqual([]);
};

test("saves settings with If-Match and no version in the body", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/loyalty");
  await expect(page.getByRole("heading", { name: "Loyalty", level: 1 })).toBeVisible();
  await expect(page.getByLabel("Currency", { exact: true })).toHaveValue("LKR");
  await page.getByLabel("Minor units per point", { exact: true }).fill("200");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect
    .poll(() => calls.find((c) => c.method === "PUT")?.body)
    .toMatchObject({
      currency: "LKR",
      earnMinorPerPoint: 200,
      offlineCapBps: 5000,
      expiryMonths: 12,
      offlineCapMaxMinor: null,
    });
  const put = calls.find((c) => c.method === "PUT");
  expect(put?.ifMatch).toBe('"3"');
  expect(put?.key).toMatch(UUIDV7);
  expect(put?.body).not.toHaveProperty("version");
  await expect(page.getByText("Settings saved.")).toBeVisible();
  await a11y(page);
});

test("a never-configured programme shows the setup notice and saves as version 0", async ({
  page,
}) => {
  const state = initialState();
  state.settings = { ...CONFIGURED, version: 0 };
  const calls = await mockApi(page, state);
  await page.goto("/loyalty");
  await expect(page.getByText("The programme is not set up yet.")).toBeVisible();
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect.poll(() => calls.find((c) => c.method === "PUT")?.ifMatch).toBe('"0"');
});

test("shows a field message for an invalid value and sends nothing", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/loyalty");
  await page.getByLabel("Minor units per point", { exact: true }).fill("0");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Enter the minor units per point, 1 or more.")).toBeVisible();
  expect(calls.some((c) => c.method === "PUT")).toBe(false);
});

test("adds a tier with the earn rate as a percentage", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/loyalty?tab=tiers");
  await expect(page.getByRole("cell", { name: "Silver" })).toBeVisible();
  await page.getByRole("button", { name: "Add tier" }).click();
  const dialog = page.getByRole("dialog", { name: "Add tier" });
  await dialog.getByLabel("Name (required)", { exact: true }).fill("Gold");
  await dialog.getByLabel("Rank", { exact: true }).fill("2");
  await dialog.getByLabel("Lifetime points needed", { exact: true }).fill("500");
  await dialog.getByLabel("Earn rate, percent", { exact: true }).fill("150");
  await dialog.getByRole("button", { name: "Add tier" }).click();
  await expect
    .poll(() => calls.find((c) => c.method === "POST" && c.path === "/v1/loyalty/tiers")?.body)
    .toEqual({
      // The client mints the tier id (UUIDv7) so a retried submit is idempotent.
      id: expect.stringMatching(UUIDV7),
      name: "Gold",
      rank: 2,
      minLifetimePoints: 500,
      multiplierBps: 15000,
    });
  await expect(page.getByRole("cell", { name: "150%" })).toBeVisible();
  await a11y(page);
});

test("rewards are deactivated, not deleted, and the edit carries the version", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/loyalty?tab=rewards");
  await page.getByRole("button", { name: "Edit reward Coffee" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Coffee" });
  await dialog.getByLabel("Offer this reward at the till", { exact: true }).uncheck();
  await dialog.getByRole("button", { name: "Save reward" }).click();
  await expect.poll(() => calls.find((c) => c.method === "PATCH")?.ifMatch).toBe('"1"');
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
    name: "Coffee",
    costPoints: 100,
    valueMinor: 500,
    currency: "LKR",
    active: false,
  });
  await a11y(page);
});

test("resolves a flagged redemption with a note and moves no points", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/loyalty?tab=flagged");
  await expect(page.getByText("No customer on the sale")).toBeVisible();
  await page
    .getByRole("button", { name: `Resolve redemption for sale ${uuid(70).slice(-8)}` })
    .click();
  const dialog = page.getByRole("dialog", { name: "Resolve this redemption?" });
  await dialog.getByLabel("Note (optional)", { exact: true }).fill("Checked at the till");
  await dialog.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect
    .poll(() => calls.find((c) => c.path.endsWith("/resolve"))?.body)
    .toEqual({ note: "Checked at the till" });
  await expect(page.getByText("Nothing to review")).toBeVisible();
  await a11y(page);
});

test("the flagged tab is in the URL and an unknown tab falls back to settings", async ({
  page,
}) => {
  await mockApi(page);
  await page.goto("/loyalty?tab=flagged");
  await expect(page.getByRole("tab", { name: "Flagged" })).toHaveAttribute("aria-selected", "true");
  await page.goto("/loyalty?tab=nonsense");
  await expect(page.getByRole("tab", { name: "Settings" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});
