import { wiseBizVitest } from "@wise-biz/testing";
import { defineConfig, mergeConfig } from "vitest/config";

export default mergeConfig(
  wiseBizVitest({ testTimeout: 120_000 }),
  defineConfig({
    test: {
      globalSetup: ["./test/global-setup.ts"],
      coverage: { exclude: ["src/main.ts"] },
      // ai-core guards its provider modules with `server-only`, which throws without this condition.
      execArgv: ["--conditions=react-server"],
    },
  }),
);
