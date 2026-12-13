import { wiseBizVitest } from "@wise-biz/testing";
import { mergeConfig } from "vitest/config";

import type { ViteUserConfig } from "vitest/config";

// Pure lib modules are unit-tested here; pages are covered by Playwright and Lighthouse (P2-07d).
const config: ViteUserConfig = mergeConfig(
  wiseBizVitest({ coverage: { lines: 90, functions: 90, branches: 85, statements: 90 } }),
  {
    resolve: { alias: { "@sf": `${import.meta.dirname}/src` } },
    test: { include: ["src/**/*.test.ts"] },
  },
);
// mergeConfig concatenates arrays; the coverage scope must replace the shared default, not extend it.
if (config.test?.coverage !== undefined) {
  config.test.coverage.include = ["src/lib/{cart,collect,csp,payment-check,seo,theme,url}.ts"];
}

export default config;
