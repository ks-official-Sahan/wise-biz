import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page, Route } from "@playwright/test";

/** The order page's pay links against a mocked API (no database). */

const uuid = (n: number): string => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const BRANCH = uuid(10);
const LOC = uuid(20);
const ORDER = uuid(300);
const ACTIVE = uuid(901);
const EXPIRED = uuid(902);

interface Call {
  method: string;
  path: string;
  idempotencyKey: string | null;
}

const order = {
  id: ORDER,
  orderNo: 7,
  orderRef: "ORD-7",
  channel: "phone",
  kind: "standard",
  fulfilment: "pickup",
  status: "confirmed",
  outcome: null,
  branchId: BRANCH,
  locationId: LOC,
  customerId: null,
  deliveryAddressId: null,
  quoteId: null,
  priceListId: uuid(30),
  currency: "USD",
  discountMinor: 0,
  taxMinor: 0,
  totalMinor: 5000,
  paidMinor: 0,
  cancelRefundMinor: 0,
  holdExpiresAt: null,
  notes: "",
  version: 1,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
  lines: [],
  payments: [],
  schedule: [],
};

async function mockApi(
  page: Page,
  permissions: string[],
): Promise<{ calls: Call[]; listed: () => number }> {
  const calls: Call[] = [];
  let listed = 0;
  const links = [
    {
      id: ACTIVE,
      orderId: ORDER,
      amountMinor: 2500,
      expiresAt: "2099-01-01T00:00:00Z",
      createdAt: "2026-12-02T10:00:00Z",
      revokedAt: null as string | null,
      status: "active",
    },
    {
      id: EXPIRED,
      orderId: ORDER,
      amountMinor: null,
      expiresAt: "2026-12-02T09:00:00Z",
      createdAt: "2026-12-01T09:00:00Z",
      revokedAt: null as string | null,
      status: "expired",
    },
  ];
  await page.route("**/v1/**", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (req.method() !== "GET")
      calls.push({
        method: req.method(),
        path,
        idempotencyKey: req.headers()["idempotency-key"] ?? null,
      });

    if (path === "/v1/auth/get-session")
      return json(200, {
        session: { id: "s1", activeTenantId: "t1" },
        user: { id: "u1", email: "staff@example.test", name: "Staff" },
      });
    if (path === "/v1/tenancy/me/tenants")
      return json(200, {
        tenants: [
          { tenantId: "t1", name: "Shop", membershipId: "m1", onboardedAt: "2026-10-01T00:00:00Z" },
        ],
      });
    if (path === "/v1/tenancy/me/permissions") return json(200, { permissions });
    if (path === `/v1/tenancy/branches/${BRANCH}/locations`)
      return json(200, { locations: [{ locationId: LOC, name: "Shop floor" }] });
    if (path === `/v1/orders/orders/${ORDER}`) return json(200, order);
    if (path === "/v1/payments/links" && url.searchParams.get("orderId") === ORDER) {
      listed++;
      return json(200, { items: links });
    }
    if (path === `/v1/payments/links/${ACTIVE}/revoke` && req.method() === "POST") {
      const l = links[0];
      if (l !== undefined) {
        l.status = "revoked";
        l.revokedAt = new Date().toISOString();
      }
      return json(200, l);
    }
    return json(404, { status: 404, title: "Not found" });
  });
  return { calls, listed: () => listed };
}

const a11y = async (page: Page) => {
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
    .analyze();
  expect(result.violations).toEqual([]);
};

test("lists an order's pay links and revokes the active one", async ({ page }) => {
  const api = await mockApi(page, ["orders:read", "payments:read", "payments:write"]);
  await page.goto(`/orders/${ORDER}`);
  await expect(page.getByRole("heading", { name: "Pay links" })).toBeVisible();
  const table = page.getByRole("table", { name: "Pay links for ORD-7" });
  await expect(table.getByText("$25.00")).toBeVisible();
  await expect(table.getByText("What is owed")).toBeVisible();
  await expect(table.getByText("Active")).toBeVisible();
  await expect(table.getByText("Expired")).toBeVisible();
  // Only the active link can be revoked.
  await expect(table.getByRole("button", { name: /Revoke the pay link/ })).toHaveCount(1);
  await a11y(page);

  await table.getByRole("button", { name: /Revoke the pay link/ }).click();
  const dialog = page.getByRole("dialog", { name: "Revoke this pay link?" });
  await expect(dialog).toBeVisible();
  const before = api.listed();
  await dialog.getByRole("button", { name: "Revoke link" }).click();
  await expect(dialog).toBeHidden();
  await expect(table.getByText("Revoked")).toBeVisible();
  await expect(table.getByRole("button", { name: /Revoke the pay link/ })).toHaveCount(0);
  expect(api.listed()).toBeGreaterThan(before);
  expect(api.calls).toEqual([
    {
      method: "POST",
      path: `/v1/payments/links/${ACTIVE}/revoke`,
      idempotencyKey: expect.any(String) as unknown as string,
    },
  ]);
});

test("a reader sees the links but no Revoke; without payments:read the section is gone", async ({
  page,
}) => {
  await mockApi(page, ["orders:read", "payments:read"]);
  await page.goto(`/orders/${ORDER}`);
  const table = page.getByRole("table", { name: "Pay links for ORD-7" });
  await expect(table.getByText("$25.00")).toBeVisible();
  await expect(table.getByRole("button", { name: /Revoke/ })).toHaveCount(0);
  await expect(table.getByRole("columnheader", { name: "Actions" })).toHaveCount(0);

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockApi(page, ["orders:read"]);
  await page.goto(`/orders/${ORDER}`);
  await expect(page.getByRole("heading", { name: "ORD-7", level: 1 })).toBeVisible();
  // mayShow is optimistic while permissions load (the server 404s the list), so only the end state is checked.
  await expect(page.getByRole("heading", { name: "Pay links" })).toHaveCount(0);
});
