import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import { expectStatus, send, signInDemoOwner, switchToDemoTenant, uuidv7 } from "./api.ts";

import type { Page } from "@playwright/test";

/**
 * Shopper journey on the seeded demo store (demo.shop.localhost). Seeds a category, a one-variant product, a price and
 * stock through the API, then drives the storefront. Needs the compose stack, `pnpm -F api dev` and `next start` (the
 * webServer in playwright.config.ts). Opt in with E2E_FULL=1 and DEMO_PASSWORD.
 */
test.skip(process.env.E2E_FULL !== "1", "Set E2E_FULL=1 with the API and compose stack running.");
test.describe.configure({ mode: "serial" });

const PRICE_MINOR = 125_000; // LKR 1,250.00
const NEW_PRICE_MINOR = 99_000; // LKR 990.00
const PROJECTION_TIMEOUT_MS = 15_000;
const PRICE_TIMEOUT_MS = 10_000;

const tag = Date.now().toString(36);

interface Seed {
  readonly cookie: string;
  readonly categoryId: string;
  readonly categoryName: string;
  readonly productId: string;
  readonly productName: string;
  readonly variantId: string;
  readonly priceListId: string;
  /** The price list version after the seed prices; the next price write must send it. */
  readonly priceVersion: number;
}

interface PriceListRow {
  readonly id: string;
  readonly version: number;
  readonly currency: string;
  readonly branchId: string | null;
  readonly customerGroup: string | null;
  readonly archived: boolean;
}

interface Offer {
  readonly price?: string | number;
  readonly priceCurrency?: string;
  readonly availability?: string;
}

interface ProductLd {
  readonly "@type": "Product";
  readonly name: string;
  readonly image?: readonly string[];
  readonly offers?: readonly Offer[];
}

interface BreadcrumbLd {
  readonly "@type": "BreadcrumbList";
  readonly itemListElement: readonly { readonly position: number; readonly item: string }[];
}

let seed: Seed | undefined;

function requireSeed(): Seed {
  if (seed === undefined) throw new Error("the seed did not run");
  return seed;
}

/** One API call that must return the expected status. Returns the JSON body. */
async function call<T>(
  label: string,
  method: "GET" | "POST" | "PUT",
  path: string,
  cookie: string,
  status: number,
  body?: unknown,
): Promise<T> {
  const reply = await send(method, path, { cookie, body });
  expectStatus(label, reply, status);
  return reply.body as T;
}

async function createSeed(): Promise<Seed> {
  const cookie = await signInDemoOwner();
  await switchToDemoTenant(cookie);

  const categoryId = uuidv7();
  const categoryName = `E2E Shelf ${tag}`;
  await call("create category", "POST", "/v1/catalog/categories", cookie, 201, {
    id: categoryId,
    name: categoryName,
  });

  const productId = uuidv7();
  const variantId = uuidv7();
  const productName = `E2E Tea ${tag}`;
  await call("create product", "POST", "/v1/catalog/products", cookie, 201, {
    id: productId,
    name: productName,
    description: "Loose leaf.",
    categoryId,
    variants: [{ id: variantId, sku: `E2E-${tag}`, name: "100g", tracksBatches: false }],
  });

  // The shop's default list: branch-wide, no customer group, LKR, not archived.
  const lists = await call<{ priceLists: PriceListRow[] }>(
    "list price lists",
    "GET",
    "/v1/pricing/price-lists",
    cookie,
    200,
  );
  let list = lists.priceLists.find(
    (l) => l.branchId === null && l.customerGroup === null && !l.archived && l.currency === "LKR",
  );
  if (list === undefined) {
    const regions = await call<{ taxRegions: { id: string }[] }>(
      "list tax regions",
      "GET",
      "/v1/pricing/tax-regions",
      cookie,
      200,
    );
    let taxRegionId = regions.taxRegions[0]?.id;
    if (taxRegionId === undefined) {
      const region = await call<{ id: string }>(
        "create tax region",
        "POST",
        "/v1/pricing/tax-regions",
        cookie,
        201,
        { code: "e2e", name: "E2E", inclusive: true, strategy: "per-line", rules: [] },
      );
      taxRegionId = region.id;
    }
    list = await call<PriceListRow>(
      "create price list",
      "POST",
      "/v1/pricing/price-lists",
      cookie,
      201,
      { name: "Retail", currency: "LKR", taxRegionId },
    );
  }

  const priced = await call<{ version: number }>(
    "set prices",
    "PUT",
    `/v1/pricing/price-lists/${list.id}/prices`,
    cookie,
    200,
    { version: list.version, prices: [{ variantId, priceMinor: PRICE_MINOR }] },
  );

  // Stock on the first branch's first location, so the product is "in" stock on the storefront.
  const branches = await call<{ branches: { branchId: string }[] }>(
    "list branches",
    "GET",
    "/v1/tenancy/branches",
    cookie,
    200,
  );
  const branchId = branches.branches[0]?.branchId;
  if (branchId === undefined) throw new Error("the demo tenant has no branch");
  const locations = await call<{ locations: { locationId: string }[] }>(
    "list locations",
    "GET",
    `/v1/tenancy/branches/${branchId}/locations`,
    cookie,
    200,
  );
  const locationId = locations.locations[0]?.locationId;
  if (locationId === undefined) throw new Error("the branch has no location");
  // Inventory learns the variant from the catalog event (outbox, Kafka, worker): 422 until that projection lands.
  const receipt = {
    locationId,
    currency: "LKR",
    lines: [{ variantId, qty: "20", unitCostMinor: 50_000 }],
  };
  const deadline = Date.now() + PROJECTION_TIMEOUT_MS;
  let received = await send("POST", "/v1/inventory/receipts", { cookie, body: receipt });
  while (received.status === 422 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    received = await send("POST", "/v1/inventory/receipts", { cookie, body: receipt });
  }
  expectStatus("receive stock", received, 201);

  return {
    cookie,
    categoryId,
    categoryName,
    productId,
    productName,
    variantId,
    priceListId: list.id,
    priceVersion: priced.version,
  };
}

test.beforeAll(async () => {
  seed = await createSeed();
});

/** Reloads until `ready` holds. Stock and price projections lag a write by a few seconds (storefront caches 5 s). */
async function reloadUntil(
  page: Page,
  ready: () => Promise<boolean>,
  timeout: number,
): Promise<void> {
  await expect
    .poll(
      async () => {
        if (await ready()) return true;
        await page.reload();
        return false;
      },
      { timeout, intervals: [500] },
    )
    .toBe(true);
}

async function noAxeViolations(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
    .analyze();
  expect(result.violations).toEqual([]);
}

/** Every JSON-LD block on the page, parsed, of the given @type (undefined when absent). */
async function jsonLd<T extends { readonly "@type": string }>(
  page: Page,
  type: T["@type"],
): Promise<T | undefined> {
  const texts = await page.locator('script[type="application/ld+json"]').allTextContents();
  const items = texts.map((t) => JSON.parse(t) as T);
  return items.find((item) => item["@type"] === type);
}

function hasAvailability(product: ProductLd | undefined): product is ProductLd {
  return (product?.offers ?? []).some((o) => o.availability?.startsWith("https://schema.org/"));
}

async function productWithAvailability(page: Page): Promise<ProductLd> {
  const deadline = Date.now() + PROJECTION_TIMEOUT_MS;
  let product = await jsonLd<ProductLd>(page, "Product");
  while (!hasAvailability(product)) {
    if (Date.now() > deadline) throw new Error("product JSON-LD never showed an availability");
    await page.reload();
    product = await jsonLd<ProductLd>(page, "Product");
  }
  return product;
}

test("shopper browses to a product, adds it to the cart and every page is accessible", async ({
  page,
}) => {
  const s = requireSeed();

  await page.goto("/");
  const categoryLink = page
    .getByRole("navigation", { name: "Categories" })
    .getByRole("link", { name: s.categoryName });
  // The new category reaches the cached shop pages after the catalog projection and the 5 s revalidate.
  await reloadUntil(page, async () => (await categoryLink.count()) === 1, PROJECTION_TIMEOUT_MS);
  await categoryLink.click();
  await expect(page.getByRole("heading", { name: s.categoryName, level: 1 })).toBeVisible();
  await noAxeViolations(page);

  await page.getByRole("link", { name: s.productName }).first().click();
  await expect(page.getByRole("heading", { name: s.productName, level: 1 })).toBeVisible();
  await expect(page.locator(".pdp .price")).toContainText("1,250.00");
  await noAxeViolations(page);

  const addButton = page.getByRole("button", { name: "Add to cart" });
  await reloadUntil(page, async () => (await addButton.count()) === 1, PROJECTION_TIMEOUT_MS);
  await addButton.click();
  await expect(page.getByRole("status")).toContainText("Added to cart");

  await page.getByRole("link", { name: "View cart" }).click();
  await expect(page).toHaveURL(/\/cart$/);
  await expect(page.getByRole("link", { name: s.productName })).toBeVisible();
  await noAxeViolations(page);
});

test("product page structured data carries price, currency, availability and breadcrumbs", async ({
  page,
}) => {
  const s = requireSeed();
  await page.goto(`/p/${s.productId}`);

  const product = await productWithAvailability(page);
  expect(product.name).toBe(s.productName);
  expect(product.offers).toHaveLength(1);
  const offer = product.offers?.[0];
  expect(String(offer?.price)).toBe("1250.00");
  expect(offer?.priceCurrency).toBe("LKR");
  expect(offer?.availability ?? "").toMatch(/^https:\/\/schema\.org\//);
  // The seed uploads no media, so the product has no image. When one exists it must be an absolute URL.
  for (const src of product.image ?? []) expect(src).toMatch(/^https?:\/\//);

  const crumbs = await jsonLd<BreadcrumbLd>(page, "BreadcrumbList");
  const items = crumbs?.itemListElement ?? [];
  expect(items.length).toBeGreaterThanOrEqual(2);
  for (const [i, item] of items.entries()) {
    expect(item.position).toBe(i + 1);
    expect(item.item).toMatch(/^https?:\/\//);
  }
});

test("a price change reaches the product page within 10 seconds", async ({ page }) => {
  const s = requireSeed();
  await page.goto(`/p/${s.productId}`);
  await expect(page.locator(".pdp .price")).toContainText("1,250.00");

  const t0 = Date.now();
  await call(
    "change price",
    "PUT",
    `/v1/pricing/price-lists/${s.priceListId}/prices`,
    s.cookie,
    200,
    {
      version: s.priceVersion,
      prices: [{ variantId: s.variantId, priceMinor: NEW_PRICE_MINOR }],
    },
  );

  await reloadUntil(
    page,
    async () => (await page.locator(".pdp .price").filter({ hasText: "990.00" }).count()) > 0,
    PRICE_TIMEOUT_MS,
  );
  expect(Date.now() - t0).toBeLessThanOrEqual(PRICE_TIMEOUT_MS);
});

const MAILPIT = (process.env.MAILPIT_URL ?? "http://localhost:8025").replace(/\/+$/, "");

/** The shopper's newest sign-in code from the dev mail catcher (the code leads the subject). */
async function signInCode(to: string): Promise<string> {
  const deadline = Date.now() + PROJECTION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
    const found = (await res.json()) as { messages?: readonly { Subject: string }[] };
    const code = /^(\d{6}) /.exec(found.messages?.[0]?.Subject ?? "")?.[1];
    if (code !== undefined) return code;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("no sign-in code arrived");
}

// Needs the API started with PAYMENTS_SIMULATOR_SECRET and PAYMENTS_SIMULATOR_API_URL (the dev gateway).
test("shopper places a pickup order and pays it online on the gateway's page", async ({ page }) => {
  const s = requireSeed();
  const email = `shopper-${tag}@example.com`;

  await page.goto(`/p/${s.productId}`);
  const addButton = page.getByRole("button", { name: "Add to cart" });
  await reloadUntil(page, async () => (await addButton.count()) === 1, PROJECTION_TIMEOUT_MS);
  await addButton.click();
  await expect(page.getByRole("status")).toContainText("Added to cart");

  await page.goto("/checkout");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByLabel(/^Code sent to/).fill(await signInCode(email));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Place pickup order" }).click();
  await expect(page).toHaveURL(/\/o\/[0-9a-f-]{36}$/);
  const orderUrl = page.url();
  await expect(page.locator("dt.order-due")).toHaveText("Pay at pickup");

  await page.getByRole("button", { name: "Pay online" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Pay");
  await page.getByRole("button", { name: "Approve payment" }).click();

  // The simulator tells the shop before it sends the shopper back, so the order is paid on arrival.
  await expect(page).toHaveURL(orderUrl);
  await expect(page.locator("dt.order-due")).toHaveText("Paid");
  await expect(page.getByRole("button", { name: "Pay online" })).toHaveCount(0);
  await noAxeViolations(page);
});
