import { join } from "node:path";

import { defineModule } from "@wise-biz/module-kit";
import { definePermissions } from "@wise-biz/policy";

import { THEMING_EVENTS } from "./events.ts";
import { mountRoutes } from "./http.ts";

import type { WbModule } from "@wise-biz/module-kit";
import type { ObjectStore } from "@wise-biz/storage";

export {
  CardTemplateChangedV1,
  LogoChangedV1,
  ReceiptTemplateChangedV1,
  ThemePublishedV1,
} from "./events.ts";
export { contrastIssues, loadTheme, publishCommand } from "./application.ts";

export const THEMING_PERMISSIONS = definePermissions("theming", ["read", "write"]);

/** The look of the business: versioned themes (draft, publish, rollback), receipt templates and logos. */
export function createThemingModule(opts: { store: ObjectStore }): WbModule {
  return defineModule({
    name: "theming",
    migrationsDir: join(import.meta.dirname, "..", "migrations"),
    permissions: THEMING_PERMISSIONS,
    events: [...THEMING_EVENTS],
    routes: (app, deps) => {
      mountRoutes(app, deps, opts.store);
    },
  });
}
