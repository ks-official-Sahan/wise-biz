import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";

const HOST = "127.0.0.1";
const PORT = "4174";
const packageDir = fileURLToPath(new URL(".", import.meta.url));

// Playwright's own Chromium needs macOS 14+; on older hosts point this at an installed Chrome.
// Expo types process.env values as any.
const chromePath = process.env.PLAYWRIGHT_CHROMIUM_PATH as string | undefined;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.spec\.ts/,
  // Baselines live next to the spec: e2e/__screenshots__/<name>-<project>-<platform>.png
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}-{projectName}-{platform}{ext}",
  expect: {
    // Four workers each boot the app and SQLite: a cold boot can pass the default 5 s, so a check waits up to 10 s.
    timeout: 10_000,
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      maxDiffPixelRatio: 0.01,
    },
  },
  fullyParallel: true,
  // Each test boots the app and a local SQLite: more than four at once starves the machine and times out.
  workers: 4,
  forbidOnly: process.env.CI !== undefined,
  retries: process.env.CI !== undefined ? 1 : 0,
  reporter: process.env.CI !== undefined ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    ...(chromePath === undefined ? {} : { launchOptions: { executablePath: chromePath } }),
    baseURL: `http://${HOST}:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    // dist/ must exist: run `pnpm -F pos export:web` first (the e2e scripts do not build).
    command: `node e2e/serve.mjs ${PORT} ${HOST}`,
    cwd: packageDir,
    url: `http://${HOST}:${PORT}`,
    reuseExistingServer: process.env.CI === undefined,
    stdout: "ignore",
    stderr: "pipe",
  },
});
