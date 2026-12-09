import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page, Route } from "@playwright/test";

/**
 * Customers against a mocked API (no database). The mock keeps a small in-memory state per test. Phone and email
 * fixtures are placeholders: +10000000000 and a@example.test.
 */

// One test at a time: the mocked flows share one dev/prod server, and parallel browsers starve its page loads.
test.describe.configure({ mode: "serial" });

const uuid = (n: number): string => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const C1 = uuid(1);
const C2 = uuid(2);
const G1 = uuid(10);
const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Call {
  method: string;
  path: string;
  query: string;
  body: unknown;
  key: string | undefined;
}

interface Customer {
  id: string;
  displayName: string;
  groupId: string | null;
  phone: string | null;
  email: string | null;
  note: string | null;
  possibleDuplicateOf: string | null;
  mergedInto: string | null;
  erased: boolean;
  consents: { id: string; purpose: string; granted: boolean; source: string; recordedAt: string }[];
  addresses: {
    id: string;
    label: string;
    line1: string;
    city: string;
    country: string;
    isDefault: boolean;
  }[];
  updatedAt: string;
}

interface Group {
  id: string;
  name: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const NOW = "2026-11-11T09:00:00.000Z";

const summary = (c: Customer) => ({
  id: c.id,
  displayName: c.displayName,
  groupId: c.groupId,
  hasPhone: c.phone !== null,
  hasEmail: c.email !== null,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: c.updatedAt,
  possibleDuplicateOf: c.possibleDuplicateOf,
  mergedInto: c.mergedInto,
});

const profile = (c: Customer) => ({
  ...summary(c),
  phone: c.phone,
  email: c.email,
  note: c.note,
  addresses: c.addresses,
  consents: c.consents,
});

function baseCustomers(): Customer[] {
  return [
    {
      id: C1,
      displayName: "Ada Lovelace",
      groupId: G1,
      phone: "+10000000000",
      email: "a@example.test",
      note: null,
      possibleDuplicateOf: null,
      mergedInto: null,
      erased: false,
      consents: [],
      addresses: [],
      updatedAt: "2026-11-02T00:00:00.000Z",
    },
    {
      id: C2,
      displayName: "Ada L.",
      groupId: null,
      phone: null,
      email: "a@example.test",
      note: null,
      possibleDuplicateOf: C1,
      mergedInto: null,
      erased: false,
      consents: [],
      addresses: [],
      updatedAt: "2026-11-03T00:00:00.000Z",
    },
  ];
}

interface MockOptions {
  customers?: Customer[];
  groups?: Group[];
}

async function mockApi(page: Page, options: MockOptions = {}): Promise<Call[]> {
  const calls: Call[] = [];
  const customers: Customer[] = options.customers ?? baseCustomers();
  const groups: Group[] = options.groups ?? [
    { id: G1, name: "Staff", archivedAt: null, createdAt: NOW, updatedAt: NOW },
  ];

  await page.route("**/v1/**", (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const body: unknown =
      req.postData() === null ? undefined : JSON.parse(req.postData() ?? "null");
    calls.push({
      method: req.method(),
      path,
      query: url.search,
      body,
      key: req.headers()["idempotency-key"],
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

    // Groups before /{id}: "groups" is never an id.
    if (path === "/v1/customers/groups" && req.method() === "GET")
      return json(200, { items: groups });
    if (path === "/v1/customers/groups" && req.method() === "POST") {
      const b = body as { name: string };
      const g: Group = {
        id: uuid(20 + groups.length),
        name: b.name,
        archivedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      };
      groups.push(g);
      return json(201, g);
    }

    if (path === "/v1/customers" && req.method() === "GET") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const dup = url.searchParams.get("duplicates") === "true";
      const items = customers
        .filter((c) => !c.erased && c.mergedInto === null)
        .filter((c) => q === "" || c.displayName.toLowerCase().startsWith(q))
        .filter((c) => !dup || c.possibleDuplicateOf !== null)
        .map(summary);
      return json(200, { items, nextCursor: null });
    }

    if (path === "/v1/customers/lookup" && req.method() === "POST") {
      const b = body as { phone?: string; email?: string };
      const hit = customers.find(
        (c) =>
          !c.erased &&
          c.mergedInto === null &&
          ((b.phone !== undefined && c.phone === b.phone) ||
            (b.email !== undefined && c.email === b.email)),
      );
      return hit === undefined
        ? json(404, { status: 404, title: "Not found" })
        : json(200, summary(hit));
    }

    if (path === "/v1/loyalty/tiers") return json(200, { items: [] });
    const loyalty = /^\/v1\/loyalty\/accounts\/([^/]+)/.exec(path);
    if (loyalty !== null) return json(404, { status: 404, title: "Not found" });

    const one = /^\/v1\/customers\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (one !== null) {
      const id = one[1] ?? "";
      const rest = one[2];
      const c = customers.find((x) => x.id === id);
      if (c === undefined || c.erased) return json(404, { status: 404, title: "Not found" });

      if (rest === undefined && req.method() === "GET") return json(200, profile(c));
      if (rest === undefined && req.method() === "PATCH") {
        const b = body as Partial<
          Pick<Customer, "displayName" | "groupId" | "phone" | "email" | "note">
        >;
        Object.assign(c, b);
        c.updatedAt = NOW;
        return json(200, summary(c));
      }
      if (rest === "consents" && req.method() === "POST") {
        const b = body as { purpose: string; granted: boolean; source: string };
        c.consents = [
          ...c.consents.filter((x) => x.purpose !== b.purpose),
          { id: uuid(300 + c.consents.length), ...b, recordedAt: NOW },
        ];
        c.updatedAt = NOW;
        return json(201, { id: uuid(300), ...b, recordedAt: NOW });
      }
      if (rest === "export" && req.method() === "POST") return json(200, profile(c));
      if (rest === "erase" && req.method() === "POST") {
        c.erased = true;
        c.displayName = "";
        return json(200, { id: c.id, erasedAt: NOW });
      }
      if (rest === "merge" && req.method() === "POST") {
        const b = body as { intoId: string };
        const target = customers.find((x) => x.id === b.intoId);
        if (target === undefined) return json(404, { status: 404, title: "Not found" });
        c.mergedInto = b.intoId;
        c.possibleDuplicateOf = null;
        return json(200, {
          customerId: c.id,
          intoId: b.intoId,
          mergedAt: NOW,
          moved: [],
          addressesMoved: 0,
        });
      }
      if (rest === "duplicate/dismiss" && req.method() === "POST") {
        c.possibleDuplicateOf = null;
        return json(200, summary(c));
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

test("searches by name, and phone or email goes to the exact lookup, never the URL", async ({
  page,
}) => {
  const calls = await mockApi(page);
  await page.goto("/customers");
  await expect(page.getByRole("heading", { name: "Customers", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Ada Lovelace" })).toBeVisible();
  await a11y(page);

  await page.getByLabel("Search by name", { exact: true }).fill("ada");
  await expect.poll(() => calls.some((c) => c.query.includes("q=ada"))).toBe(true);

  await page.getByLabel("Search by", { exact: true }).selectOption("phone");
  await page.getByLabel("Phone number, exact", { exact: true }).fill("+10000000000");
  await expect(page.getByRole("link", { name: "Ada Lovelace" })).toBeVisible();
  await expect
    .poll(() => calls.some((c) => c.method === "POST" && c.path === "/v1/customers/lookup"))
    .toBe(true);
  expect(calls.find((c) => c.path === "/v1/customers/lookup")?.body).toEqual({
    phone: "+10000000000",
  });
  // PII never in a URL: no request carries the phone number in its path or query.
  for (const c of calls) expect(`${c.path}${c.query}`).not.toContain("10000000000");
  await a11y(page);
});

test("the possible duplicates tab is in the URL and lists only flagged records", async ({
  page,
}) => {
  await mockApi(page);
  await page.goto("/customers");
  await page.getByRole("tab", { name: "Possible duplicates" }).click();
  await expect(page).toHaveURL(/duplicates=true/);
  await expect(page.getByRole("link", { name: "Ada L." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Ada Lovelace" })).toHaveCount(0);
  await a11y(page);
});

test("the profile sends only the changed fields", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto(`/customers/${C1}`);
  await expect(page.getByRole("heading", { name: "Ada Lovelace", level: 1 })).toBeVisible();
  await page.getByLabel("Note", { exact: true }).fill("VIP");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect.poll(() => calls.find((c) => c.method === "PATCH")?.body).toEqual({ note: "VIP" });
  const patch = calls.find((c) => c.method === "PATCH");
  expect(patch?.key).toMatch(UUIDV7);
  await a11y(page);
});

test("records consent and shows loyalty as not enrolled", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto(`/customers/${C1}`);
  await expect(page.getByRole("heading", { name: "No loyalty account" })).toBeVisible();
  await page.getByRole("button", { name: "Record granted for Marketing email" }).click();
  await expect
    .poll(() => calls.find((c) => c.method === "POST" && c.path.endsWith("/consents"))?.body)
    .toEqual({ purpose: "marketing_email", granted: true, source: "console" });
  await a11y(page);
});

test("merges a flagged duplicate into the record kept, after a confirmation", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto(`/customers/${C2}`);
  await expect(page.getByRole("heading", { name: "Possible duplicate" })).toBeVisible();
  await page.getByRole("radio", { name: "Keep the other customer" }).check();
  await page.getByRole("button", { name: "Merge records" }).click();
  const dialog = page.getByRole("dialog", { name: "Merge these customers?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Merge", exact: true }).click();
  await expect
    .poll(() => calls.find((c) => c.path.endsWith("/merge"))?.body)
    .toEqual({ intoId: C1 });
  await expect(page).toHaveURL(new RegExp(`/customers/${C1}$`));
});

test("erase stays disabled until ERASE is typed", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto(`/customers/${C1}`);
  await page.getByRole("button", { name: "Erase personal data" }).click();
  const dialog = page.getByRole("dialog", { name: "Erase this customer?" });
  const confirm = dialog.getByRole("button", { name: "Erase personal data" });
  await expect(confirm).toHaveAttribute("aria-disabled", "true");
  await dialog.getByLabel("Type ERASE to confirm", { exact: true }).fill("ERASE");
  await expect(confirm).not.toHaveAttribute("aria-disabled", "true");
  await confirm.click();
  await expect.poll(() => calls.some((c) => c.path.endsWith("/erase"))).toBe(true);
});

test("groups can be added", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/customers/groups");
  await expect(page.getByRole("heading", { name: "Customer groups", level: 1 })).toBeVisible();
  await page.getByLabel("New group name", { exact: true }).fill("VIP");
  await page.getByRole("button", { name: "Add group" }).click();
  await expect
    .poll(() => calls.find((c) => c.method === "POST" && c.path === "/v1/customers/groups")?.body)
    .toEqual({
      name: "VIP",
    });
  await a11y(page);
});
