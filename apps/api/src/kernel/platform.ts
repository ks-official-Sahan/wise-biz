import { DomainError } from "@wise-biz/errors";
import { requireUser } from "@wise-biz/module-kit";
import { PLATFORM_ADMIN_ROLE, PLATFORM_MODULE } from "@wise-biz/policy";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, AuthContext } from "@wise-biz/module-kit";
import type { Context, MiddlewareHandler } from "hono";

/** Every platform route lives under this prefix. Platform staff sit outside tenant matrices (security.md). */
export const PLATFORM_PATH = `/v1/${PLATFORM_MODULE}`;

export function isPlatformAdmin(auth: AuthContext): boolean {
  return auth.kind === "user" && auth.roles.includes(PLATFORM_ADMIN_ROLE);
}

/** Anyone without the platform role gets NOT_FOUND (404), never 401 or 403: the surface must not be discoverable. */
export const platformGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isPlatformAdmin(c.get("auth"))) throw new DomainError("NOT_FOUND", "Not found");
  await next();
};

/**
 * Mounts the platform API behind the guard. Later platform screens add routes here; the guard covers them all.
 */
export function mountPlatform(app: OpenAPIHono<AppEnv>): void {
  app.use(`${PLATFORM_PATH}/*`, platformGuard);
  app.get(`${PLATFORM_PATH}/session`, (c: Context<AppEnv>) =>
    c.json({ userId: requireUser(c).userId }),
  );
}
