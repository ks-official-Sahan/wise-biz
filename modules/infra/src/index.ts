import { join } from "node:path";

import { DomainError } from "@wise-biz/errors";
import { defineModule } from "@wise-biz/module-kit";

import { mountDeadLetterRoutes } from "./dead-letters.ts";
import { mountPlatformFlagRoutes } from "./platform-flags.ts";

import type { WbModule } from "@wise-biz/module-kit";

export { PLATFORM_AUDIT_SCOPE } from "./platform-flags.ts";
export { runDeadLetterReplays } from "./replay.ts";
export type { ReplayDeps } from "./replay.ts";

/** Cross-cutting delivery tables (outbox, dedupe, dead letters, platform flags) and their platform staff routes. */
export function createInfraModule(
  opts: Parameters<typeof mountDeadLetterRoutes>[1] = {},
): WbModule {
  return defineModule({
    name: "infra",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: [],
    events: [],
    routes: (app) => {
      mountDeadLetterRoutes(app, opts);
      // Fails closed: never falls back to the wb_app pool.
      mountPlatformFlagRoutes(app, () => {
        if (opts.platformPool === undefined)
          throw new DomainError("INTERNAL", "no platform database");
        return opts.platformPool;
      });
    },
  });
}
