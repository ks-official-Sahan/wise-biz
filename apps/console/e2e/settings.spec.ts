import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page, Route } from "@playwright/test";

/** Settings against a mocked API (no database). */

interface Rule {
  prefix: string;
  itemDigits: number;
  valueDigits: number;
  kind: string;
}
interface Call {
  method: string;
  path: string;
  body: unknown;
}

async function mockApi(page: Page): Promise<Call[]> {
  const calls: Call[] = [];
  let state: { rules: Rule[] | null; version: number } = { rules: null, version: 0 };
  await page.route("**/v1/**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const body: unknown =
      req.postData() === null ? undefined : JSON.parse(req.postData() ?? "null");
    if (req.method() !== "GET") calls.push({ method: req.method(), path, body });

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
    if (path === "/v1/catalog/barcode-rules" && req.method() === "GET") return json(200, state);
    if (path === "/v1/catalog/barcode-rules" && req.method() === "PUT") {
      const b = body as { version: number; rules: Omit<Rule, "valueDigits">[] };
      if (b.version !== state.version) return json(409, { status: 409, title: "Conflict" });
      state = {
        rules: b.rules.map((r) => ({ ...r, valueDigits: 10 - r.itemDigits })),
        version: b.version + 1,
      };
      return json(200, state);
    }
    return json(404, { status: 404, title: "Not found" });
  });
  return calls;
}

test("sets the in-store label layouts tills read", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/settings?tab=labels");
  await expect(page.getByRole("heading", { name: "In-store barcode labels" })).toBeVisible();
  await expect(page.getByText("Tills use the built-in layouts below")).toBeVisible();
  await expect(page.getByText("20 IIIII WWWWW C")).toBeVisible();
  await expect(page.getByText("21 IIIII PPPPP C")).toBeVisible();

  await page.getByRole("button", { name: "Add layout" }).click();
  const third = page.getByRole("group", { name: "Layout 3" });
  await third.getByLabel("Item code digits").selectOption("4");
  await third.getByLabel("Value").selectOption("qty");
  await expect(third.getByText("22 IIII QQQQQQ C")).toBeVisible();

  await third.getByLabel("Prefix").selectOption("20");
  await expect(page.getByText("Prefix 20 is used twice.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save layouts" })).toBeDisabled();
  await third.getByLabel("Prefix").selectOption("23");

  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
    .analyze();
  expect(result.violations).toEqual([]);

  await page.getByRole("button", { name: "Save layouts" }).click();
  await expect(page.getByText("Saved. Tills pick it up on their next sync.")).toBeVisible();
  await expect(page.getByText("Tills use the built-in layouts below")).toBeHidden();
  expect(calls).toEqual([
    {
      method: "PUT",
      path: "/v1/catalog/barcode-rules",
      body: {
        version: 0,
        rules: [
          { prefix: "20", itemDigits: 5, kind: "weight_g" },
          { prefix: "21", itemDigits: 5, kind: "price_minor" },
          { prefix: "23", itemDigits: 4, kind: "qty" },
        ],
      },
    },
  ]);

  // A second save sends the version the server returned.
  await page
    .getByRole("group", { name: "Layout 3" })
    .getByRole("button", { name: "Remove" })
    .click();
  await page.getByRole("button", { name: "Save layouts" }).click();
  await expect(page.getByText("Saved. Tills pick it up on their next sync.")).toBeVisible();
  expect(calls[1]?.body).toMatchObject({ version: 1 });
});
