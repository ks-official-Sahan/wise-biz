import { createRoute } from "@hono/zod-openapi";
import { withTenantTx } from "@wise-biz/db";
import {
  asRouteResponse,
  authorize,
  requireTenant,
  requireTerminal,
  runCommand,
} from "@wise-biz/module-kit";

import {
  campaignAudience,
  createCampaignCommand,
  listCampaigns,
  patchCampaignCommand,
  sendCampaignCommand,
} from "./application/campaigns.ts";
import {
  addAddressCommand,
  createCustomerCommand,
  eraseCustomerCommand,
  exportCustomerCommand,
  dismissDuplicateCommand,
  listCustomers,
  loadProfile,
  lookupCustomer,
  mergeCustomerCommand,
  patchCustomerCommand,
  recordConsentCommand,
  removeAddressCommand,
} from "./application/customers.ts";
import { createGroupCommand, listGroups, patchGroupCommand } from "./application/groups.ts";
import {
  AddressParam,
  AddressSchema,
  AnyResponse,
  ConsentSchema,
  CreateCampaignSchema,
  CreateCustomerSchema,
  CreateGroupSchema,
  CustomerListQuery,
  Empty,
  IdParam,
  LookupSchema,
  MergeSchema,
  PatchCampaignSchema,
  PatchCustomerSchema,
  PatchGroupSchema,
} from "./schemas.ts";

import type { FieldCrypto } from "./crypto/index.ts";
import type { CustomersDeps } from "./port.ts";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, CommandOptions, ModuleDeps } from "@wise-biz/module-kit";
import type { Permission } from "@wise-biz/policy";
import type { MiddlewareHandler } from "hono";
import type { z } from "zod";

/** authorize runs as route middleware, BEFORE validation: an unauthorised caller gets 404 and learns nothing. */
const needs =
  (permission: Permission): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    authorize(c, permission);
    await next();
  };
const read = needs("customers:read");
/** A signed request is a terminal (must be active); otherwise a signed-in user with customers:read. Before validation. */
const terminalOrRead: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("device") === undefined) authorize(c, "customers:read");
  else requireTerminal(c);
  await next();
};
const write = needs("customers:write");
const exp = needs("customers:export");
const erase = needs("customers:erase");
const mergeP = needs("customers:merge");

const json = <T>(schema: T) => ({ content: { "application/json": { schema } } });
const body = <T>(schema: T) => ({ body: { required: true, ...json(schema) } });
const ok = { 200: { description: "OK", ...json(AnyResponse) } };
const created = { 201: { description: "Created", ...json(AnyResponse) } };
const tags = ["customers"];
const params = { params: IdParam };

// Group routes are registered before the /{id} routes: "/groups" must never be read as an id.
const routes = {
  listGroups: createRoute({
    method: "get",
    path: "/v1/customers/groups",
    tags,
    summary: "Customer groups",
    middleware: read,
    responses: ok,
  }),
  createGroup: createRoute({
    method: "post",
    path: "/v1/customers/groups",
    tags,
    summary: "Create a group",
    middleware: write,
    request: body(CreateGroupSchema),
    responses: created,
  }),
  patchGroup: createRoute({
    method: "patch",
    path: "/v1/customers/groups/{id}",
    tags,
    summary: "Rename or archive a group",
    middleware: write,
    request: { ...params, ...body(PatchGroupSchema) },
    responses: ok,
  }),
  listCampaigns: createRoute({
    method: "get",
    path: "/v1/customers/campaigns",
    tags,
    summary: "Campaigns, newest first (max 200)",
    middleware: read,
    responses: ok,
  }),
  createCampaign: createRoute({
    method: "post",
    path: "/v1/customers/campaigns",
    tags,
    summary: "Create a draft email campaign",
    middleware: write,
    request: body(CreateCampaignSchema),
    responses: created,
  }),
  patchCampaign: createRoute({
    method: "patch",
    path: "/v1/customers/campaigns/{id}",
    tags,
    summary: "Edit a draft campaign (409 once queued)",
    middleware: write,
    request: { ...params, ...body(PatchCampaignSchema) },
    responses: ok,
  }),
  campaignAudience: createRoute({
    method: "get",
    path: "/v1/customers/campaigns/{id}/audience",
    tags,
    summary:
      "How many customers the campaign would reach now (marketing consent granted, email present)",
    middleware: read,
    request: params,
    responses: ok,
  }),
  sendCampaign: createRoute({
    method: "post",
    path: "/v1/customers/campaigns/{id}/send",
    tags,
    summary: "Queue a draft campaign; a worker job sends it (send {} as the body)",
    middleware: write,
    request: { ...params, ...body(Empty) },
    responses: ok,
  }),
  lookup: createRoute({
    method: "post",
    path: "/v1/customers/lookup",
    tags,
    summary:
      "Find a customer by phone or email (POST: PII never in a URL); signed active terminal or customers:read",
    middleware: terminalOrRead,
    request: body(LookupSchema),
    responses: ok,
  }),
  list: createRoute({
    method: "get",
    path: "/v1/customers",
    tags,
    summary: "Customers by name prefix, keyset-paged; no PII",
    middleware: read,
    request: { query: CustomerListQuery },
    responses: ok,
  }),
  create: createRoute({
    method: "post",
    path: "/v1/customers",
    tags,
    summary: "Create a customer",
    middleware: write,
    request: body(CreateCustomerSchema),
    responses: created,
  }),
  get: createRoute({
    method: "get",
    path: "/v1/customers/{id}",
    tags,
    summary: "Decrypted customer profile",
    middleware: read,
    request: params,
    responses: ok,
  }),
  patch: createRoute({
    method: "patch",
    path: "/v1/customers/{id}",
    tags,
    summary: "Change fields (last writer wins per field by HLC)",
    middleware: write,
    request: { ...params, ...body(PatchCustomerSchema) },
    responses: ok,
  }),
  consent: createRoute({
    method: "post",
    path: "/v1/customers/{id}/consents",
    tags,
    summary: "Record a consent decision (append-only)",
    middleware: write,
    request: { ...params, ...body(ConsentSchema) },
    responses: created,
  }),
  addAddress: createRoute({
    method: "post",
    path: "/v1/customers/{id}/addresses",
    tags,
    summary: "Add an address",
    middleware: write,
    request: { ...params, ...body(AddressSchema) },
    responses: created,
  }),
  removeAddress: createRoute({
    method: "delete",
    path: "/v1/customers/{id}/addresses/{addressId}",
    tags,
    summary: "Remove an address (send {} as the body)",
    middleware: write,
    request: { params: AddressParam, ...body(Empty) },
    responses: ok,
  }),
  merge: createRoute({
    method: "post",
    path: "/v1/customers/{id}/merge",
    tags,
    summary:
      "Merge this customer (the source) into another; the source stays as a tombstone (customers:merge)",
    middleware: mergeP,
    request: { ...params, ...body(MergeSchema) },
    responses: ok,
  }),
  dismissDuplicate: createRoute({
    method: "post",
    path: "/v1/customers/{id}/duplicate/dismiss",
    tags,
    summary: "Clear the possible-duplicate flag",
    middleware: write,
    request: { ...params, ...body(Empty) },
    responses: ok,
  }),
  export: createRoute({
    method: "post",
    path: "/v1/customers/{id}/export",
    tags,
    summary: "Export everything held about a customer (audited)",
    middleware: exp,
    request: { ...params, ...body(Empty) },
    responses: ok,
  }),
  erase: createRoute({
    method: "post",
    path: "/v1/customers/{id}/erase",
    tags,
    summary: "Erase a customer's personal data; consent records stay",
    middleware: erase,
    request: { ...params, ...body(Empty) },
    responses: ok,
  }),
};

export function mountRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  ports: CustomersDeps,
  crypto: FieldCrypto,
): void {
  const reading = <T>(
    c: Parameters<typeof requireTenant>[0],
    fn: (tx: Parameters<Parameters<typeof withTenantTx>[2]>[0], tenantId: string) => Promise<T>,
  ) => {
    const tenant = requireTenant(c);
    // keys load on their own connection BEFORE the request transaction takes one (no pool deadlock)
    return crypto
      .warm(tenant.tenantId)
      .then(() => withTenantTx(deps.pool, tenant, (tx) => fn(tx, tenant.tenantId)));
  };
  // Every mutation goes through runCommand: idempotency key, one transaction, audit and outbox together.
  const cmd = <I>(
    c: Parameters<typeof runCommand>[0],
    permission: Permission,
    input: z.ZodType<I>,
    handler: CommandOptions<I>["handler"],
    idempotency?: CommandOptions<I>["idempotency"],
  ) =>
    crypto
      .warm(requireTenant(c).tenantId)
      .then(() =>
        runCommand(c, deps, {
          permission,
          input,
          handler,
          ...(idempotency ? { idempotency } : {}),
        }),
      )
      .then(asRouteResponse);

  app.openapi(routes.listGroups, async (c) => c.json(await reading(c, listGroups), 200));
  app.openapi(routes.createGroup, (c) =>
    cmd(c, "customers:write", CreateGroupSchema, (tx, b, ctx) => createGroupCommand(tx, ctx, b)),
  );
  app.openapi(routes.patchGroup, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:write", PatchGroupSchema, (tx, b, ctx) =>
      patchGroupCommand(tx, ctx, id, b),
    );
  });
  app.openapi(routes.listCampaigns, async (c) => c.json(await reading(c, listCampaigns), 200));
  app.openapi(routes.createCampaign, (c) =>
    cmd(c, "customers:write", CreateCampaignSchema, (tx, b, ctx) =>
      createCampaignCommand(tx, ctx, b),
    ),
  );
  app.openapi(routes.patchCampaign, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:write", PatchCampaignSchema, (tx, b, ctx) =>
      patchCampaignCommand(tx, ctx, id, b),
    );
  });
  app.openapi(routes.campaignAudience, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await reading(c, (tx, t) => campaignAudience(tx, t, id)), 200);
  });
  app.openapi(routes.sendCampaign, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:write", Empty, (tx, _b, ctx) => sendCampaignCommand(tx, ctx, id));
  });
  app.openapi(routes.lookup, async (c) => {
    const b = c.req.valid("json");
    // A terminal has no user session: its tenant comes from the verified device (same as catalog's barcode lookup).
    const device = c.get("device");
    const tenant =
      device === undefined
        ? requireTenant(c)
        : { tenantId: device.tenantId, requestId: c.get("requestId") };
    await crypto.warm(tenant.tenantId);
    const hit = await withTenantTx(deps.pool, tenant, (tx) =>
      lookupCustomer(tx, tenant.tenantId, b, ports, crypto),
    );
    return c.json(hit, 200);
  });
  app.openapi(routes.list, async (c) => {
    const q = c.req.valid("query");
    return c.json(await reading(c, (tx, t) => listCustomers(tx, t, q)), 200);
  });
  app.openapi(routes.create, (c) =>
    cmd(c, "customers:write", CreateCustomerSchema, (tx, b, ctx) =>
      createCustomerCommand(tx, ctx, b, ports, crypto),
    ),
  );
  app.openapi(routes.get, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await reading(c, (tx, t) => loadProfile(tx, crypto, t, id, false)), 200);
  });
  app.openapi(routes.patch, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:write", PatchCustomerSchema, (tx, b, ctx) =>
      patchCustomerCommand(tx, ctx, id, b, ports, crypto),
    );
  });
  app.openapi(routes.consent, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:write", ConsentSchema, (tx, b, ctx) =>
      recordConsentCommand(tx, ctx, id, b),
    );
  });
  app.openapi(routes.addAddress, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:write", AddressSchema, (tx, b, ctx) =>
      addAddressCommand(tx, ctx, id, b, crypto),
    );
  });
  app.openapi(routes.removeAddress, (c) => {
    const { id, addressId } = c.req.valid("param");
    return cmd(c, "customers:write", Empty, (tx, _b, ctx) =>
      removeAddressCommand(tx, ctx, id, addressId),
    );
  });
  app.openapi(routes.merge, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:merge", MergeSchema, (tx, b, ctx) =>
      mergeCustomerCommand(tx, ctx, id, b.intoId, crypto),
    );
  });
  app.openapi(routes.dismissDuplicate, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:write", Empty, (tx, _b, ctx) => dismissDuplicateCommand(tx, ctx, id));
  });
  app.openapi(routes.export, (c) => {
    const { id } = c.req.valid("param");
    // idempotency off: the response holds decrypted PII and must never be stored in the replay cache.
    return cmd(
      c,
      "customers:export",
      Empty,
      (tx, _b, ctx) => exportCustomerCommand(tx, ctx, id, crypto),
      "off",
    );
  });
  app.openapi(routes.erase, (c) => {
    const { id } = c.req.valid("param");
    return cmd(c, "customers:erase", Empty, (tx, _b, ctx) => eraseCustomerCommand(tx, ctx, id));
  });
}
