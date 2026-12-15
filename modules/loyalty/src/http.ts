import { createRoute } from "@hono/zod-openapi";
import { RedeemRequest, RedeemResponse } from "@wise-biz/contracts";
import { withTenantTx } from "@wise-biz/db";
import {
  asRouteResponse,
  authorize,
  requireEntitlement,
  requireTenant,
  runCommand,
} from "@wise-biz/module-kit";

import {
  adjustCommand,
  createEarnRuleCommand,
  createRewardCommand,
  createTierCommand,
  patchEarnRuleCommand,
  patchRewardCommand,
  patchTierCommand,
  putSettingsCommand,
} from "./application/config.ts";
import {
  getAccount,
  getSettings,
  leaderboard,
  listEarnRules,
  listFlagged,
  listLedger,
  listRewards,
  listTiers,
} from "./application/queries.ts";
import { redeemCommand, resolveRedemptionCommand } from "./application/redemptions.ts";
import {
  AdjustRequest,
  AdjustResponse,
  CreateEarnRule,
  CreateReward,
  CreateTier,
  EarnRule,
  EarnRuleList,
  CustomerParam,
  FlaggedQuery,
  IdParam,
  LeaderboardQuery,
  LeaderboardView,
  LedgerQuery,
  LoyaltyAccount,
  LoyaltyLedgerPage,
  LoyaltyRedemption,
  LoyaltyReward,
  LoyaltyTier,
  PatchEarnRule,
  PatchReward,
  PatchTier,
  RedemptionPage,
  ResolveRedemptionRequest,
  RewardList,
  SettingsInput,
  SettingsView,
  TierList,
} from "./schemas.ts";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { Permission } from "@wise-biz/policy";
import type { Context, MiddlewareHandler } from "hono";
import type { z } from "zod";

/** authorize runs as route middleware, BEFORE validation: an unauthorised caller gets 404 and learns nothing. */
const needs =
  (permission: Permission): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    authorize(c, permission);
    await next();
  };
const read = needs("loyalty:read");
const write = needs("loyalty:write");

const json = <T>(schema: T) => ({ content: { "application/json": { schema } } });
const body = <T>(schema: T) => ({ body: { required: true, ...json(schema) } });
const ok = <T>(schema: T) => ({ 200: { description: "OK", ...json(schema) } });
const created = <T>(schema: T) => ({ 201: { description: "Created", ...json(schema) } });
const tags = ["loyalty"];

const routes = {
  leaderboard: createRoute({
    method: "get",
    path: "/v1/loyalty/operators/leaderboard",
    tags,
    summary: "Operator points for one branch and UTC month (points only, ranked)",
    middleware: read,
    request: { query: LeaderboardQuery },
    responses: ok(LeaderboardView),
  }),
  account: createRoute({
    method: "get",
    path: "/v1/loyalty/accounts/{customerId}",
    tags,
    summary: "Points balance and tier (no account yet: zeros)",
    middleware: read,
    request: { params: CustomerParam },
    responses: ok(LoyaltyAccount),
  }),
  ledger: createRoute({
    method: "get",
    path: "/v1/loyalty/accounts/{customerId}/ledger",
    tags,
    summary: "Points statement, newest first, keyset-paged",
    middleware: read,
    request: { params: CustomerParam, query: LedgerQuery },
    responses: ok(LoyaltyLedgerPage),
  }),
  redeem: createRoute({
    method: "post",
    path: "/v1/loyalty/redemptions",
    tags,
    summary:
      "Redeem points against a sale (online hard gate; the client id is the idempotency key)",
    middleware: needs("loyalty:redeem"),
    request: { ...body(RedeemRequest) },
    responses: {
      200: { description: "Replay of an earlier redemption", ...json(RedeemResponse) },
      201: { description: "Redeemed", ...json(RedeemResponse) },
    },
  }),
  flagged: createRoute({
    method: "get",
    path: "/v1/loyalty/redemptions",
    tags,
    summary: "Flagged, unresolved redemptions for review (flagged=true), newest first",
    middleware: read,
    request: { query: FlaggedQuery },
    responses: ok(RedemptionPage),
  }),
  resolve: createRoute({
    method: "post",
    path: "/v1/loyalty/redemptions/{id}/resolve",
    tags,
    summary:
      "Close a flagged redemption once (moves no points: correct a balance with an adjustment). 409 if resolved or not flagged",
    middleware: needs("loyalty:adjust"),
    request: { params: IdParam, ...body(ResolveRedemptionRequest) },
    responses: ok(LoyaltyRedemption),
  }),
  adjust: createRoute({
    method: "post",
    path: "/v1/loyalty/adjustments",
    tags,
    summary:
      "Manual points correction (reason required, audited; the id is the idempotency identity)",
    middleware: needs("loyalty:adjust"),
    request: body(AdjustRequest),
    responses: { ...created(AdjustResponse), ...ok(AdjustResponse) },
  }),
  getSettings: createRoute({
    method: "get",
    path: "/v1/loyalty/settings",
    tags,
    summary: "Program settings; version 0 = never configured. ETag is the version",
    middleware: read,
    responses: ok(SettingsView),
  }),
  putSettings: createRoute({
    method: "put",
    path: "/v1/loyalty/settings",
    tags,
    summary: "Replace settings. If-Match: current version (0 on first configuration)",
    middleware: write,
    request: body(SettingsInput),
    responses: ok(SettingsView),
  }),
  listTiers: createRoute({
    method: "get",
    path: "/v1/loyalty/tiers",
    tags,
    summary: "Tiers by rank",
    middleware: read,
    responses: ok(TierList),
  }),
  createTier: createRoute({
    method: "post",
    path: "/v1/loyalty/tiers",
    tags,
    summary: "Create a tier",
    middleware: write,
    request: body(CreateTier),
    responses: created(LoyaltyTier),
  }),
  patchTier: createRoute({
    method: "patch",
    path: "/v1/loyalty/tiers/{id}",
    tags,
    summary: "Change a tier (accounts move tier at their next earn or reversal)",
    middleware: write,
    request: { params: IdParam, ...body(PatchTier) },
    responses: ok(LoyaltyTier),
  }),
  listRewards: createRoute({
    method: "get",
    path: "/v1/loyalty/rewards",
    tags,
    summary: "Rewards catalog",
    middleware: read,
    responses: ok(RewardList),
  }),
  createReward: createRoute({
    method: "post",
    path: "/v1/loyalty/rewards",
    tags,
    summary: "Create a reward",
    middleware: write,
    request: body(CreateReward),
    responses: created(LoyaltyReward),
  }),
  patchReward: createRoute({
    method: "patch",
    path: "/v1/loyalty/rewards/{id}",
    tags,
    summary: "Change or deactivate a reward. If-Match: current version",
    middleware: write,
    request: { params: IdParam, ...body(PatchReward) },
    responses: ok(LoyaltyReward),
  }),
  listEarnRules: createRoute({
    method: "get",
    path: "/v1/loyalty/earn-rules",
    tags,
    summary: "Earn rules (category and promotion multipliers), active first",
    middleware: read,
    responses: ok(EarnRuleList),
  }),
  createEarnRule: createRoute({
    method: "post",
    path: "/v1/loyalty/earn-rules",
    tags,
    summary:
      "Create an earn rule: multiplierBps 10000..100000, optional window. One active rule per kind and target (409)",
    middleware: write,
    request: body(CreateEarnRule),
    responses: created(EarnRule),
  }),
  patchEarnRule: createRoute({
    method: "patch",
    path: "/v1/loyalty/earn-rules/{id}",
    tags,
    summary: "Change or deactivate (active=false) an earn rule. If-Match: current version",
    middleware: write,
    request: { params: IdParam, ...body(PatchEarnRule) },
    responses: ok(EarnRule),
  }),
};

/**
 * Rows come from our own queries, so ids are already UUIDv7 and enums already CHECK-constrained; the contract schemas
 * brand them. This is the one reviewed cast that bridges the database types to the route's response type.
 */
const as = <S extends z.ZodType>(_schema: S, v: unknown) => v as z.output<S>;

export function mountRoutes(app: OpenAPIHono<AppEnv>, deps: ModuleDeps): void {
  const reading = <T>(
    c: Context<AppEnv>,
    fn: (tx: Parameters<Parameters<typeof withTenantTx>[2]>[0], tenantId: string) => Promise<T>,
  ) => {
    const tenant = requireTenant(c);
    return withTenantTx(deps.pool, tenant, (tx) => fn(tx, tenant.tenantId));
  };

  // Plan gate before the per-route permission middleware: a missing plan feature is 402 for any member, and a
  // non-member is still 401/404 from requireTenant. Reads stay open so history survives a downgrade.
  app.use("/v1/loyalty/*", async (c, next) => {
    if (c.req.method !== "GET") await requireEntitlement(c as Context<AppEnv>, deps, "loyalty");
    await next();
  });

  app.openapi(routes.leaderboard, async (c) => {
    const { branchId, month } = c.req.valid("query");
    authorize(c, "loyalty:read", { branchId }); // branch outside the caller's scope: 404
    return c.json(
      as(LeaderboardView, await reading(c, (tx, t) => leaderboard(tx, t, branchId, month))),
      200,
    );
  });
  app.openapi(routes.account, async (c) => {
    const { customerId } = c.req.valid("param");
    return c.json(
      as(LoyaltyAccount, await reading(c, (tx, t) => getAccount(tx, t, customerId))),
      200,
    );
  });
  app.openapi(routes.ledger, async (c) => {
    const { customerId } = c.req.valid("param");
    const q = c.req.valid("query");
    return c.json(
      as(LoyaltyLedgerPage, await reading(c, (tx, t) => listLedger(tx, t, customerId, q))),
      200,
    );
  });
  app.openapi(routes.redeem, (c) =>
    runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:redeem",
      input: RedeemRequest,
      handler: (tx, b, ctx) => redeemCommand(tx, ctx, b),
    }).then(asRouteResponse),
  );
  app.openapi(routes.flagged, async (c) => {
    const q = c.req.valid("query");
    return c.json(as(RedemptionPage, await reading(c, (tx, t) => listFlagged(tx, t, q))), 200);
  });
  app.openapi(routes.resolve, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:adjust",
      input: ResolveRedemptionRequest,
      handler: (tx, b, ctx) => resolveRedemptionCommand(tx, ctx, id, b),
    }).then(asRouteResponse);
  });
  app.openapi(routes.adjust, (c) =>
    runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:adjust",
      input: AdjustRequest,
      handler: (tx, b, ctx) => adjustCommand(tx, ctx, b),
    }).then(asRouteResponse),
  );
  app.openapi(routes.getSettings, async (c) => {
    const s = await reading(c, (tx, t) => getSettings(tx, t));
    c.header("ETag", `"${String(s.version)}"`);
    return c.json(as(SettingsView, s), 200);
  });
  app.openapi(routes.putSettings, (c) => {
    const ifMatch = c.req.header("if-match");
    return runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:write",
      input: SettingsInput,
      handler: (tx, b, ctx) => putSettingsCommand(tx, ctx, ifMatch, b),
    }).then(asRouteResponse);
  });
  app.openapi(routes.listTiers, async (c) =>
    c.json(as(TierList, await reading(c, listTiers)), 200),
  );
  app.openapi(routes.createTier, (c) =>
    runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:write",
      input: CreateTier,
      handler: (tx, b, ctx) => createTierCommand(tx, ctx, b),
    }).then(asRouteResponse),
  );
  app.openapi(routes.patchTier, (c) => {
    const { id } = c.req.valid("param");
    return runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:write",
      input: PatchTier,
      handler: (tx, b, ctx) => patchTierCommand(tx, ctx, id, b),
    }).then(asRouteResponse);
  });
  app.openapi(routes.listRewards, async (c) =>
    c.json(as(RewardList, await reading(c, listRewards)), 200),
  );
  app.openapi(routes.createReward, (c) =>
    runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:write",
      input: CreateReward,
      handler: (tx, b, ctx) => createRewardCommand(tx, ctx, b),
    }).then(asRouteResponse),
  );
  app.openapi(routes.patchReward, (c) => {
    const { id } = c.req.valid("param");
    const ifMatch = c.req.header("if-match");
    return runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:write",
      input: PatchReward,
      handler: (tx, b, ctx) => patchRewardCommand(tx, ctx, id, ifMatch, b),
    }).then(asRouteResponse);
  });
  app.openapi(routes.listEarnRules, async (c) =>
    c.json(as(EarnRuleList, await reading(c, listEarnRules)), 200),
  );
  app.openapi(routes.createEarnRule, (c) =>
    runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:write",
      input: CreateEarnRule,
      handler: (tx, b, ctx) => createEarnRuleCommand(tx, ctx, b),
    }).then(asRouteResponse),
  );
  app.openapi(routes.patchEarnRule, (c) => {
    const { id } = c.req.valid("param");
    const ifMatch = c.req.header("if-match");
    return runCommand(c, deps, {
      entitlement: "loyalty",
      permission: "loyalty:write",
      input: PatchEarnRule,
      handler: (tx, b, ctx) => patchEarnRuleCommand(tx, ctx, id, ifMatch, b),
    }).then(asRouteResponse);
  });
}
