import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page, Route } from "@playwright/test";

/**
 * Customer campaigns against a mocked API (no database). The mock keeps a small in-memory state per test. No contact
 * details are used; ids are placeholder UUIDv7s.
 */

test.describe.configure({ mode: "serial" });

const uuid = (n: number): string => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Campaign {
  id: string;
  name: string;
  subject: string;
  body: string;
  segment: {
    recencyDays: number | null;
    minFrequency: number | null;
    minMonetaryMinor: number | null;
    groupId: string | null;
  };
  status: "draft" | "queued" | "sending" | "sent";
  createdAt: string;
  queuedAt: string | null;
  sentAt: string | null;
  sentCount: number;
  skippedCount: number;
  failedCount: number;
}

interface Call {
  method: string;
  path: string;
  body: unknown;
  key: string | undefined;
}

function initialCampaigns(): Campaign[] {
  return [
    {
      id: uuid(80),
      name: "Winter sale",
      subject: "Winter is here",
      body: "Come in for the winter sale.",
      segment: { recencyDays: 90, minFrequency: null, minMonetaryMinor: null, groupId: null },
      status: "sent",
      createdAt: "2026-11-01T09:00:00.000Z",
      queuedAt: "2026-11-02T09:00:00.000Z",
      sentAt: "2026-11-02T09:05:00.000Z",
      sentCount: 12,
      skippedCount: 3,
      failedCount: 1,
    },
  ];
}

async function mockApi(page: Page, campaigns: Campaign[] = initialCampaigns()): Promise<Call[]> {
  const calls: Call[] = [];

  await page.route("**/v1/**", (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const json = (status: number, b: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    const body: unknown =
      req.postData() === null ? undefined : JSON.parse(req.postData() ?? "null");
    calls.push({ method, path, body, key: req.headers()["idempotency-key"] });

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
    if (path === "/v1/customers/groups")
      return json(200, {
        items: [
          {
            id: uuid(90),
            name: "Staff",
            archivedAt: null,
            createdAt: "2026-10-01T00:00:00Z",
            updatedAt: "2026-10-01T00:00:00Z",
          },
        ],
      });

    if (path === "/v1/customers/campaigns" && method === "GET")
      return json(200, { items: campaigns });
    if (path === "/v1/customers/campaigns" && method === "POST") {
      const b = body as Omit<
        Campaign,
        | "id"
        | "status"
        | "createdAt"
        | "queuedAt"
        | "sentAt"
        | "sentCount"
        | "skippedCount"
        | "failedCount"
      >;
      const created: Campaign = {
        ...b,
        id: uuid(81 + campaigns.length),
        status: "draft",
        createdAt: "2026-12-09T09:00:00.000Z",
        queuedAt: null,
        sentAt: null,
        sentCount: 0,
        skippedCount: 0,
        failedCount: 0,
      };
      campaigns.unshift(created);
      return json(201, created);
    }

    const one = /^\/v1\/customers\/campaigns\/([^/]+)(\/audience|\/send)?$/.exec(path);
    if (one !== null) {
      const c = campaigns.find((x) => x.id === one[1]);
      if (c === undefined) return json(404, { status: 404, title: "Not found" });
      if (one[2] === "/audience" && method === "GET") return json(200, { count: 4 });
      if (one[2] === "/send" && method === "POST") {
        if (c.status !== "draft") return json(409, { status: 409, title: "Conflict" });
        c.status = "queued";
        c.queuedAt = "2026-12-09T09:10:00.000Z";
        return json(202, c);
      }
      if (one[2] === undefined && method === "PATCH") {
        if (c.status !== "draft") return json(409, { status: 409, title: "Conflict" });
        Object.assign(c, body as object);
        return json(200, c);
      }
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

test("lists campaigns with status and counters in words", async ({ page }) => {
  await mockApi(page);
  await page.goto("/customers/campaigns");
  await expect(page.getByRole("heading", { name: "Campaigns", level: 1 })).toBeVisible();
  const list = page.getByRole("list", { name: "Campaigns" });
  await expect(list.getByText("Sent", { exact: true })).toBeVisible();
  await expect(list.getByText("Sent 12, skipped 3, failed 1")).toBeVisible();
  await a11y(page);
});

test("creates a draft with an Idempotency-Key and the plain-words rule", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/customers/campaigns");
  await page.getByLabel("Name (required)").fill("Staff thanks");
  await page.getByLabel("Email subject (required)").fill("Thank you");
  await page.getByLabel("Message (required)").fill("Thanks for all you do.");
  await page.getByLabel("Minimum spend (LKR)").fill("100");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect
    .poll(() => calls.find((c) => c.method === "POST")?.body)
    .toMatchObject({
      name: "Staff thanks",
      segment: { minMonetaryMinor: 10000, groupId: null },
    });
  const post = calls.find((c) => c.method === "POST");
  expect(post?.key).toMatch(UUIDV7);
  await expect(
    page
      .getByText("Only customers who agreed to marketing and have an email address get it.")
      .first(),
  ).toBeVisible();
});

test("send shows the audience count and queues the draft once", async ({ page }) => {
  const calls = await mockApi(page, [
    {
      id: uuid(82),
      name: "Staff thanks",
      subject: "Thank you",
      body: "Thanks for all you do.",
      segment: { recencyDays: null, minFrequency: null, minMonetaryMinor: null, groupId: null },
      status: "draft",
      createdAt: "2026-12-01T09:00:00.000Z",
      queuedAt: null,
      sentAt: null,
      sentCount: 0,
      skippedCount: 0,
      failedCount: 0,
    },
  ]);
  await page.goto("/customers/campaigns");
  await page.getByRole("button", { name: "Staff thanks" }).click();
  await page.getByRole("button", { name: "Send campaign" }).click();
  const dialog = page.getByRole("dialog", { name: "Send this campaign?" });
  await expect(dialog.getByText("4 customers will get this.")).toBeVisible();
  await dialog.getByRole("button", { name: "Send campaign" }).click();
  await expect
    .poll(() => calls.filter((c) => c.method === "POST" && c.path.endsWith("/send")).length)
    .toBe(1);
  await expect(page.getByRole("button", { name: "Keep it as it is" })).toHaveCount(0);
  await a11y(page);
});
