import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";

import { mountDeadLetterRoutes } from "./dead-letters.ts";

import type { WbModule } from "@wise-biz/module-kit";

export { runDeadLetterReplays } from "./replay.ts";
export type { ReplayDeps } from "./replay.ts";

/** Cross-cutting delivery tables (outbox, dedupe, dead letters) and the platform staff dead-letter triage routes. */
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
    },
  });
}
