import { createRoute, z } from "@hono/zod-openapi";
import { withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import {
  asRouteResponse,
  authorize,
  requireEntitlement,
  requireTenant,
  requireTerminal,
  runCommand,
} from "@wise-biz/module-kit";
import { tenantKey } from "@wise-biz/storage";

import {
  listVersions,
  loadCardTemplate,
  loadFont,
  loadLogo,
  loadTemplates,
  loadTheme,
  raced,
  publishCommand,
  restoreCommand,
  saveCardTemplateCommand,
  saveDraftCommand,
  saveFontCommand,
  saveLogoCommand,
  saveTemplateCommand,
  fontKeyFormat,
  fontStream,
} from "./application.ts";
import {
  CardTemplateSchema,
  CardTemplateStateSchema,
  FontSchema,
  FontStateSchema,
  FONT_TYPES,
  FontUploadSchema,
  LogoSchema,
  LogoStateSchema,
  LogoUploadedSchema,
  LogoUploadSchema,
  PublishSchema,
  ReceiptQuerySchema,
  ReceiptTemplateSchema,
  ReceiptTemplatesSchema,
  RestoreSchema,
  SaveCardTemplateSchema,
  SaveDraftSchema,
  SaveFontSchema,
  SaveLogoSchema,
  SaveReceiptTemplateSchema,
  ThemeStateSchema,
  ThemeVersionSchema,
  VersionsSchema,
} from "./schemas.ts";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { ObjectStore } from "@wise-biz/storage";
import type { Context, MiddlewareHandler } from "hono";

/** authorize runs as route middleware, i.e. BEFORE validation: an unauthorised caller gets 404 and learns nothing. */
const needs =
  (permission: "theming:read" | "theming:write"): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    authorize(c, permission);
    await next();
  };
const read = needs("theming:read");
const write = needs("theming:write");
/** Tills cache the body font offline: an active terminal of the tenant may fetch it too. */
const terminalOrRead: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("device") === undefined) authorize(c, "theming:read");
  else requireTerminal(c);
  await next();
};
const json = <T>(schema: T) => ({ content: { "application/json": { schema } } });
const body = <T>(schema: T) => ({ body: { required: true, ...json(schema) } });
const ok = <T>(schema: T) => ({ 200: { description: "OK", ...json(schema) } });
const tags = ["theming"];

const routes = {
  state: createRoute({
    method: "get",
    path: "/v1/theming/theme",
    tags,
    summary: "The published theme and the draft being edited",
    middleware: read,
    responses: ok(ThemeStateSchema),
  }),
  saveDraft: createRoute({
    method: "put",
    path: "/v1/theming/theme/draft",
    tags,
    summary: "Save the draft (any theme the schema accepts; contrast is checked on publish)",
    middleware: write,
    request: body(SaveDraftSchema),
    responses: ok(ThemeVersionSchema),
  }),
  publish: createRoute({
    method: "post",
    path: "/v1/theming/theme/publish",
    tags,
    summary: "Publish the draft as the next version; 422 while a colour pair fails contrast",
    middleware: write,
    request: body(PublishSchema),
    responses: ok(ThemeVersionSchema),
  }),
  versions: createRoute({
    method: "get",
    path: "/v1/theming/theme/versions",
    tags,
    summary: "Published and archived versions, newest first",
    middleware: read,
    responses: ok(VersionsSchema),
  }),
  restore: createRoute({
    method: "post",
    path: "/v1/theming/theme/restore",
    tags,
    summary: "Copy an older version into the draft (publish it to roll back)",
    middleware: write,
    request: body(RestoreSchema),
    responses: ok(ThemeVersionSchema),
  }),
  templates: createRoute({
    method: "get",
    path: "/v1/theming/receipt-templates",
    tags,
    summary: "The business receipt template and, with branchId, that branch's override",
    middleware: read,
    request: { query: ReceiptQuerySchema },
    responses: ok(ReceiptTemplatesSchema),
  }),
  saveTemplate: createRoute({
    method: "put",
    path: "/v1/theming/receipt-templates",
    tags,
    summary: "Create or replace the template of the business or of one branch (optimistic version)",
    middleware: write,
    request: body(SaveReceiptTemplateSchema),
    responses: ok(ReceiptTemplateSchema),
  }),
  cardTemplate: createRoute({
    method: "get",
    path: "/v1/theming/card-template",
    tags,
    summary: "The business loyalty card design, or null before the first save",
    middleware: read,
    responses: ok(CardTemplateStateSchema),
  }),
  saveCardTemplate: createRoute({
    method: "put",
    path: "/v1/theming/card-template",
    tags,
    summary: "Create or replace the loyalty card design (optimistic version)",
    middleware: write,
    request: body(SaveCardTemplateSchema),
    responses: ok(CardTemplateSchema),
  }),
  logo: createRoute({
    method: "get",
    path: "/v1/theming/logo",
    tags,
    summary: "The business logos (light, dark, receipt), or null before the first save",
    middleware: read,
    responses: ok(LogoStateSchema),
  }),
  saveLogo: createRoute({
    method: "put",
    path: "/v1/theming/logo",
    tags,
    summary:
      "Create or replace the logos (optimistic version); each key must be an uploaded object",
    middleware: write,
    request: body(SaveLogoSchema),
    responses: ok(LogoSchema),
  }),
  logoUpload: createRoute({
    method: "post",
    path: "/v1/theming/logo/uploads",
    tags,
    summary: "A presigned PUT for one logo image; save its key with PUT /v1/theming/logo",
    middleware: write,
    request: body(LogoUploadSchema),
    responses: { 201: { description: "Created", ...json(LogoUploadedSchema) } },
  }),
  logoImage: createRoute({
    method: "get",
    path: "/v1/theming/logo/{variant}",
    tags,
    summary: "The saved light or dark logo image",
    middleware: read,
    request: { params: z.object({ variant: z.enum(["light", "dark"]) }) },
    responses: {
      200: { description: "Image", content: { "image/*": { schema: z.string() } } },
      404: { description: "No logo saved for this variant" },
    },
  }),
  font: createRoute({
    method: "get",
    path: "/v1/theming/font",
    tags,
    summary: "The business body font that overrides the theme's curated one, or null",
    middleware: read,
    responses: ok(FontStateSchema),
  }),
  saveFont: createRoute({
    method: "put",
    path: "/v1/theming/font",
    tags,
    summary:
      "Set (licence confirmed, uploaded WOFF2, TTF or OTF) or clear (key null) the body font; optimistic version",
    middleware: write,
    request: body(SaveFontSchema),
    responses: ok(FontSchema),
  }),
  fontUpload: createRoute({
    method: "post",
    path: "/v1/theming/font/uploads",
    tags,
    summary:
      "A presigned PUT for one WOFF2, TTF or OTF font; save its key with PUT /v1/theming/font",
    middleware: write,
    request: body(FontUploadSchema),
    responses: { 201: { description: "Created", ...json(LogoUploadedSchema) } },
  }),
  fontFile: createRoute({
    method: "get",
    path: "/v1/theming/font/file",
    tags,
    summary: "The saved body font file (font/woff2, font/ttf or font/otf, by its key)",
    middleware: terminalOrRead,
    responses: {
      200: {
        description: "Font",
        content: {
          "font/woff2": { schema: z.string() },
          "font/ttf": { schema: z.string() },
          "font/otf": { schema: z.string() },
        },
      },
      404: { description: "No font saved" },
    },
  }),
};

const UPLOAD_TTL_SECONDS = 15 * 60;
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;
const TYPE_OF: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

export function mountRoutes(app: OpenAPIHono<AppEnv>, deps: ModuleDeps, store: ObjectStore): void {
  const reading = <T>(
    c: Parameters<typeof requireTenant>[0],
    fn: (tx: Parameters<Parameters<typeof withTenantTx>[2]>[0], tenantId: string) => Promise<T>,
  ) => {
    const tenant = requireTenant(c);
    return withTenantTx(deps.pool, tenant, (tx) => fn(tx, tenant.tenantId));
  };

  // Plan gate (branding.custom_fonts): uploading or setting a body font needs the feature; reading it stays open.
  app.use("/v1/theming/font", async (c, next) => {
    if (c.req.method !== "GET")
      await requireEntitlement(c as Context<AppEnv>, deps, "branding.custom_fonts");
    await next();
  });
  app.use("/v1/theming/font/uploads", async (c, next) => {
    if (c.req.method !== "GET")
      await requireEntitlement(c as Context<AppEnv>, deps, "branding.custom_fonts");
    await next();
  });
  app.openapi(routes.state, async (c) => c.json(await reading(c, loadTheme), 200));
  app.openapi(routes.versions, async (c) => c.json(await reading(c, listVersions), 200));
  app.openapi(routes.cardTemplate, async (c) => c.json(await reading(c, loadCardTemplate), 200));
  app.openapi(routes.templates, async (c) => {
    const { branchId } = c.req.valid("query");
    return c.json(await reading(c, (tx, t) => loadTemplates(tx, t, branchId)), 200);
  });

  app.openapi(
    routes.saveDraft,
    (c) =>
      runCommand(c, deps, {
        permission: "theming:write",
        input: SaveDraftSchema,
        handler: (tx, b, ctx) => raced(() => saveDraftCommand(tx, ctx, b)),
      }) as never,
  );
  app.openapi(
    routes.publish,
    (c) =>
      runCommand(c, deps, {
        permission: "theming:write",
        input: PublishSchema,
        handler: (tx, _b, ctx) => publishCommand(tx, ctx),
      }) as never,
  );
  app.openapi(
    routes.restore,
    (c) =>
      runCommand(c, deps, {
        permission: "theming:write",
        input: RestoreSchema,
        handler: (tx, b, ctx) => restoreCommand(tx, ctx, b),
      }) as never,
  );
  app.openapi(
    routes.saveTemplate,
    (c) =>
      runCommand(c, deps, {
        permission: "theming:write",
        input: SaveReceiptTemplateSchema,
        handler: (tx, b, ctx) => raced(() => saveTemplateCommand(tx, ctx, b)),
      }) as never,
  );
  app.openapi(
    routes.saveCardTemplate,
    (c) =>
      runCommand(c, deps, {
        permission: "theming:write",
        input: SaveCardTemplateSchema,
        handler: (tx, b, ctx) => raced(() => saveCardTemplateCommand(tx, ctx, b)),
      }) as never,
  );

  app.openapi(routes.logo, async (c) => c.json(await reading(c, loadLogo), 200));
  app.openapi(
    routes.saveLogo,
    (c) =>
      runCommand(c, deps, {
        permission: "theming:write",
        input: SaveLogoSchema,
        handler: (tx, b, ctx) => raced(() => saveLogoCommand(tx, ctx, b, store)),
      }) as never,
  );
  // Signs a URL only: no row, nothing changes until the save, which checks the object exists.
  app.openapi(routes.logoUpload, (c) => {
    const tenant = requireTenant(c);
    const b = c.req.valid("json");
    const key = tenantKey(tenant.tenantId, "logo", `${deps.ids.uuidv7()}.${EXT[b.contentType]}`);
    const url = store.presignPut(key, {
      contentType: b.contentType,
      contentLength: b.bytes,
      expiresSeconds: UPLOAD_TTL_SECONDS,
    });
    const headers = { "content-type": b.contentType, "content-length": String(b.bytes) };
    return c.json({ key, method: "PUT" as const, url, headers }, 201);
  });
  app.openapi(routes.logoImage, async (c) => {
    const { variant } = c.req.valid("param");
    const { logo } = await reading(c, loadLogo);
    const key = variant === "light" ? logo?.light : logo?.dark;
    const stream = key == null ? null : await store.get(key);
    if (key == null || stream === null) throw new DomainError("NOT_FOUND", "No logo saved.");
    return asRouteResponse(
      c.body(stream, 200, {
        "content-type": TYPE_OF[key.slice(key.lastIndexOf(".") + 1)] ?? "application/octet-stream",
        "cache-control": "private, no-cache",
        "x-content-type-options": "nosniff",
      }),
    );
  });

  app.openapi(routes.font, async (c) => c.json(await reading(c, loadFont), 200));
  app.openapi(
    routes.saveFont,
    (c) =>
      runCommand(c, deps, {
        permission: "theming:write",
        entitlement: "branding.custom_fonts",
        input: SaveFontSchema,
        handler: (tx, b, ctx) => raced(() => saveFontCommand(tx, ctx, b, store)),
      }) as never,
  );
  app.openapi(routes.fontUpload, (c) => {
    const tenant = requireTenant(c);
    const b = c.req.valid("json");
    const type = FONT_TYPES[b.format];
    const key = tenantKey(tenant.tenantId, "font", `${deps.ids.uuidv7()}.${b.format}`);
    const url = store.presignPut(key, {
      contentType: type,
      contentLength: b.bytes,
      expiresSeconds: UPLOAD_TTL_SECONDS,
    });
    const headers = { "content-type": type, "content-length": String(b.bytes) };
    return c.json({ key, method: "PUT" as const, url, headers }, 201);
  });
  app.openapi(routes.fontFile, async (c) => {
    const device = c.get("device");
    // A till has no user session: its tenant comes from the verified device signature.
    const scope =
      device === undefined
        ? requireTenant(c)
        : { tenantId: device.tenantId, requestId: c.get("requestId") };
    const { font } = await withTenantTx(deps.pool, scope, (tx) => loadFont(tx, scope.tenantId));
    const format = font?.key == null ? null : fontKeyFormat(scope.tenantId, font.key);
    const stored = font?.key == null || format === null ? null : await store.get(font.key);
    // The upload URL outlives the save, so the bytes are checked again: only the key's own format is served.
    const stream = stored === null || format === null ? null : await fontStream(stored, format);
    if (stream === null || format === null) throw new DomainError("NOT_FOUND", "No font saved.");
    return asRouteResponse(
      c.body(stream, 200, {
        "content-type": FONT_TYPES[format],
        "cache-control": "private, no-cache",
        "x-content-type-options": "nosniff",
      }),
    );
  });
}
