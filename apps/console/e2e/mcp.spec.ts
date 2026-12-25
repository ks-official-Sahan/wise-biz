import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page, Route } from "@playwright/test";

/** Connected MCP clients against a mocked API (no database). */

interface Call {
  body: unknown;
  key: string | undefined;
}

const grant = (id: string, clientName: string, userName: string, mine: boolean) => ({
  id,
  clientName,
  userName,
  mine,
  createdAt: "2026-12-01T09:00:00Z",
  lastUsedAt: id === "g1" ? "2026-12-20T09:00:00Z" : null,
});

async function mockApi(page: Page): Promise<Call[]> {
  const calls: Call[] = [];
  let grants = [grant("g2", "Cursor", "Nimal Perera", false), grant("g1", "Claude", "Owner", true)];
  await page.route("**/v1/**", async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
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
    if (path === "/v1/mcp-grants") return json(200, { grants, nextCursor: null });
    if (path === "/v1/mcp-grants/revoke") {
      const body = JSON.parse(req.postData() ?? "null") as { grantId: string };
      calls.push({ body, key: req.headers()["idempotency-key"] });
      grants = grants.filter((g) => g.id !== body.grantId);
      return json(200, { id: body.grantId });
    }
    return json(404, { status: 404, title: "Not found" });
  });
  return calls;
}

test("shows how to connect, and revokes a connected client", async ({ page }) => {
  const calls = await mockApi(page);
  // The narrowest layout: nothing may scroll sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/mcp");
  await expect(page.getByRole("heading", { name: "AI assistants (MCP)" })).toBeVisible();
  for (const name of ["Claude Desktop", "Claude Code", "Cursor", "VS Code"])
    await expect(page.getByRole("button", { name: `Copy for ${name}` })).toBeVisible();
  await expect(page.getByText("Connected by Nimal Perera")).toBeVisible();
  await expect(page.getByText("Last used")).toBeVisible();
  await expect(page.getByText("Last use not recorded")).toBeVisible();

  const axe = () => new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag22aa"]).analyze();
  expect((await axe()).violations).toEqual([]);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);

  await page.getByRole("button", { name: "Revoke Cursor, Nimal Perera" }).click();
  const dialog = page.getByRole("dialog", { name: "Revoke Cursor?" });
  await expect(dialog).toBeVisible();
  expect((await axe()).violations).toEqual([]);
  await dialog.getByRole("button", { name: "Revoke access" }).click();

  await expect(page.getByText("Cursor can no longer reach this business.")).toBeVisible();
  await expect(page.getByText("Connected by Nimal Perera")).toBeHidden();
  await expect(page.getByRole("heading", { name: "Connected clients" })).toBeFocused();
  expect(calls).toEqual([{ body: { grantId: "g2" }, key: expect.any(String) as unknown }]);
});
