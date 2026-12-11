import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";

// The seeded demo store (scripts/seed-demo.mts). Chromium resolves *.localhost to loopback; bare localhost is no store.
const HOST = "demo.shop.localhost";
const PORT = "3003";
const packageDir = fileURLToPath(new URL(".", import.meta.url));
// Playwright's own Chromium needs macOS 14+; on older hosts point this at an installed Chrome.
const chromePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.spec\.ts/,
  forbidOnly: process.env.CI !== undefined,
  retries: process.env.CI !== undefined ? 1 : 0,
  reporter: process.env.CI !== undefined ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://${HOST}:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Pixel 7"],
        browserName: "chromium",
        ...(chromePath === undefined ? {} : { launchOptions: { executablePath: chromePath } }),
      },
    },
  ],
  webServer: {
    // .next/ must exist: run `pnpm -F storefront build` first. Needs the compose stack, `pnpm db:seed` data and
    // `pnpm -F api dev`. next start runs as production, so the API origin must be explicit.
    command: "pnpm start",
    cwd: packageDir,
    env: { API_ORIGIN: process.env.API_ORIGIN ?? "http://localhost:3001" },
    // Node cannot resolve *.localhost; robots.txt answers on any host.
    url: `http://localhost:${PORT}/robots.txt`,
    reuseExistingServer: process.env.CI === undefined,
    stdout: "ignore",
    stderr: "pipe",
  },
});
