import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

import { lockIdempotencyKey, saveIdempotencyResponse, withTenantTx } from "@wise-biz/db";
import { DomainError } from "@wise-biz/errors";
import { DEFAULT_IDEMPOTENCY_TTL_MS, requestHash } from "@wise-biz/module-kit";

import { parseHost } from "./host.ts";
import { OtpRequestSchema, OtpVerifySchema, ShopperOrderSchema } from "./schemas.ts";
import { getSite } from "./site.ts";

import type { HostResolver } from "./host.ts";
import type { StorefrontPorts } from "./ports.ts";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { TxHandle } from "@wise-biz/db";
import type { AppEnv, ModuleDeps } from "@wise-biz/module-kit";
import type { Context } from "hono";
import type { z } from "zod";

/** The storefront app's route handlers send the shopper's session token here (from an httpOnly cookie). */
export const SHOPPER_TOKEN_HEADER = "x-shopper-token";

const OTP_TTL_MS = 10 * 60_000;
/** Codes per email per OTP_TTL_MS; past this the request still answers 202 but sends nothing. */
const OTP_PER_WINDOW = 3;
/** Wrong guesses per code before it is dead (the column CHECK allows exactly this many). */
const OTP_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const KEY_RE = /^[A-Za-z0-9_-]{8,255}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const Uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOT_FOUND = { type: "about:blank", title: "Not found", status: 404, code: "NOT_FOUND" };
const NOT_TAKING = "This store is not taking online orders yet.";

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export interface CheckoutOptions {
  baseDomain: string;
  resolver: HostResolver;
  /** HMAC key for email and code hashes. Server-side only; rotating it voids live codes, not sessions. */
  shopperSecret: string;
}

/** True when the site can take pickup orders (the public store page shows the cart only then). */
export const checkoutReady = (
  site: { enabled: boolean; pickupBranchId: string | null } | undefined,
): boolean => site?.enabled === true && site.pickupBranchId !== null;

/**
 * Shopper sign-in (email one-time code), pickup checkout, own-order status, and pay online (P2-08b). No card data
 * here: the shopper pays on the gateway's hosted page, or at pickup. Every response is `no-store`; nothing is cached.
 */
export function mountCheckoutRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: ModuleDeps,
  ports: StorefrontPorts,
  opts: CheckoutOptions,
): void {
  const hmac = (s: string): string =>
    createHmac("sha256", opts.shopperSecret).update(s).digest("hex");

  const tenantOf = async (c: Context<AppEnv>): Promise<string | undefined> => {
    const key = parseHost(c.req.header("x-storefront-host"), opts.baseDomain);
    return key === undefined ? undefined : opts.resolver.resolve(key);
  };

  const body = async <T extends z.ZodType>(c: Context<AppEnv>, schema: T): Promise<z.infer<T>> => {
    const raw: unknown = await c.req.json().catch(() => undefined);
    const r = schema.safeParse(raw);
    if (!r.success) throw new DomainError("VALIDATION_FAILED", "invalid request");
    return r.data;
  };

  const ctxOf = (c: Context<AppEnv>, tenantId: string) => ({
    tenantId,
    requestId: c.get("requestId"),
    now: new Date(deps.clock.now()),
    ids: deps.ids,
  });

  /** The signed-in shopper's customer id, or UNAUTHENTICATED. Runs in the store's tenant tx. */
  const shopperOf = async (tx: TxHandle, c: Context<AppEnv>, now: Date): Promise<string> => {
    const token = c.req.header(SHOPPER_TOKEN_HEADER);
    if (token === undefined || !TOKEN_RE.test(token))
      throw new DomainError("UNAUTHENTICATED", "Sign in to continue");
    const r = await tx.query<{ customer_id: string }>(
      `select customer_id from storefront.shopper_sessions
       where tenant_id = current_setting('app.tenant_id')::uuid and token_hash = $1 and expires_at > $2`,
      [sha256(token), now],
    );
    const id = r.rows[0]?.customer_id;
    if (id === undefined) throw new DomainError("UNAUTHENTICATED", "Sign in to continue");
    return id;
  };

  const noStore = (c: Context<AppEnv>) => {
    c.header("Cache-Control", "no-store");
  };

  app.post("/v1/storefront/public/otp", async (c) => {
    noStore(c);
    const tenantId = await tenantOf(c);
    if (tenantId === undefined) return c.json(NOT_FOUND, 404);
    const { email } = await body(c, OtpRequestSchema);
    const ctx = ctxOf(c, tenantId);
    const send = await withTenantTx(deps.pool, ctx, async (tx) => {
      const emailHash = hmac(`${tenantId}:${email}`);
      const recent = await tx.query<{ n: string }>(
        `select count(*) as n from storefront.shopper_otps
         where tenant_id = $1 and email_hash = $2 and created_at > $3`,
        [tenantId, emailHash, new Date(ctx.now.getTime() - OTP_TTL_MS)],
      );
      if (Number(recent.rows[0]?.n ?? 0) >= OTP_PER_WINDOW) return undefined;
      const id = ctx.ids.uuidv7();
      const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
      await tx.query(
        `insert into storefront.shopper_otps (tenant_id, id, email_hash, code_hash, expires_at, created_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          tenantId,
          id,
          emailHash,
          hmac(`${id}:${code}`),
          new Date(ctx.now.getTime() + OTP_TTL_MS),
          ctx.now,
        ],
      );
      const store = await ports.store(tx, tenantId);
      return { code, storeName: store?.name ?? "Our store" };
    });
    // Mail goes out after commit; the same 202 whether or not a code was sent, so this is no email oracle.
    if (send !== undefined) await ports.sendSignInCode({ to: email, ...send });
    return c.body(null, 202);
  });

  app.post("/v1/storefront/public/otp/verify", async (c) => {
    noStore(c);
    const tenantId = await tenantOf(c);
    if (tenantId === undefined) return c.json(NOT_FOUND, 404);
    const { email, code } = await body(c, OtpVerifySchema);
    const ctx = ctxOf(c, tenantId);
    // A failed guess returns (not throws) so the attempt counter commits.
    const out = await withTenantTx(deps.pool, ctx, async (tx) => {
      const r = await tx.query<{ id: string; code_hash: string; attempts: number }>(
        `select id, code_hash, attempts from storefront.shopper_otps
         where tenant_id = $1 and email_hash = $2 and consumed_at is null and expires_at > $3
         order by created_at desc, id desc limit 1 for update`,
        [tenantId, hmac(`${tenantId}:${email}`), ctx.now],
      );
      const row = r.rows[0];
      if (row === undefined || row.attempts >= OTP_MAX_ATTEMPTS) return undefined;
      const want = Buffer.from(row.code_hash, "hex");
      const got = Buffer.from(hmac(`${row.id}:${code}`), "hex");
      if (!timingSafeEqual(want, got)) {
        await tx.query(
          `update storefront.shopper_otps set attempts = attempts + 1 where tenant_id = $1 and id = $2`,
          [tenantId, row.id],
        );
        return undefined;
      }
      await tx.query(
        `update storefront.shopper_otps set consumed_at = $3 where tenant_id = $1 and id = $2`,
        [tenantId, row.id, ctx.now],
      );
      const customerId = await ports.shopperCustomer(tx, ctx, email);
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(ctx.now.getTime() + SESSION_TTL_MS);
      await tx.query(
        `insert into storefront.shopper_sessions (tenant_id, token_hash, customer_id, expires_at, created_at)
         values ($1, $2, $3, $4, $5)`,
        [tenantId, sha256(token), customerId, expiresAt, ctx.now],
      );
      return { token, expiresAt: expiresAt.toISOString() };
    });
    if (out === undefined)
      throw new DomainError("UNAUTHENTICATED", "That code is wrong or has expired");
    return c.json(out, 200);
  });

  app.post("/v1/storefront/public/signout", async (c) => {
    noStore(c);
    const tenantId = await tenantOf(c);
    const token = c.req.header(SHOPPER_TOKEN_HEADER);
    if (tenantId !== undefined && token !== undefined && TOKEN_RE.test(token)) {
      await withTenantTx(deps.pool, ctxOf(c, tenantId), (tx) =>
        tx.query(
          `delete from storefront.shopper_sessions where tenant_id = $1 and token_hash = $2`,
          [tenantId, sha256(token)],
        ),
      );
    }
    return c.body(null, 204);
  });

  app.post("/v1/storefront/public/orders", async (c) => {
    noStore(c);
    const tenantId = await tenantOf(c);
    if (tenantId === undefined) return c.json(NOT_FOUND, 404);
    const key = c.req.header("idempotency-key");
    if (key === undefined || !KEY_RE.test(key))
      throw new DomainError("VALIDATION_FAILED", "Idempotency-Key header is required");
    const input = await body(c, ShopperOrderSchema);
    const ctx = ctxOf(c, tenantId);
    const stored = await withTenantTx(deps.pool, ctx, async (tx) => {
      const customerId = await shopperOf(tx, c, ctx.now);
      // Scoped to the shopper so two shoppers' keys never collide; fixed length fits the 255-char limit.
      const lockKey = `sf:${sha256(`${customerId}:${key}`)}`;
      const hash = requestHash("POST", "/v1/storefront/public/orders", input);
      const lock = await lockIdempotencyKey(tx, { key: lockKey, requestHash: hash });
      if (lock.state === "replay") return lock.response;
      if (lock.state === "mismatch")
        throw new DomainError(
          "IDEMPOTENCY_MISMATCH",
          "Idempotency-Key was used with a different request",
        );
      const site = await getSite(tx);
      const branchId = checkoutReady(site) ? site?.pickupBranchId : null;
      if (branchId == null || site?.pickupLocationId == null)
        throw new DomainError("CONFLICT", NOT_TAKING);
      const list = await ports.checkoutPriceList(tx, tenantId, ctx.now);
      if (list === undefined) throw new DomainError("CONFLICT", NOT_TAKING);
      const order = await ports.placeOrder(
        tx,
        { ...ctx, customerId },
        {
          branchId,
          locationId: site.pickupLocationId,
          priceListId: list.id,
          notes: input.notes ?? "",
          lines: input.lines.map((l) => ({ variantId: l.variantId, qty: String(l.qty) })),
        },
      );
      const response = { status: 201, bodyText: JSON.stringify(order), headers: {} };
      await saveIdempotencyResponse(tx, {
        key: lockKey,
        requestHash: hash,
        response,
        ttlMs: deps.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS,
      });
      return response;
    });
    return c.body(stored.bodyText, stored.status as 201, { "content-type": "application/json" });
  });

  app.get("/v1/storefront/public/orders/:id", async (c) => {
    noStore(c);
    const tenantId = await tenantOf(c);
    const id = c.req.param("id");
    if (tenantId === undefined || !Uuid.test(id)) return c.json(NOT_FOUND, 404);
    const ctx = ctxOf(c, tenantId);
    const order = await withTenantTx(deps.pool, ctx, async (tx) => {
      const customerId = await shopperOf(tx, c, ctx.now);
      return ports.order(tx, { ...ctx, customerId }, id);
    });
    return order === undefined ? c.json(NOT_FOUND, 404) : c.json(order, 200);
  });

  app.post("/v1/storefront/public/orders/:id/pay", async (c) => {
    noStore(c);
    const tenantId = await tenantOf(c);
    const id = c.req.param("id");
    const returnUrl = returnUrlFor(c.req.header("x-storefront-host") ?? "", id);
    if (tenantId === undefined || returnUrl === undefined || !Uuid.test(id))
      return c.json(NOT_FOUND, 404);
    const ctx = ctxOf(c, tenantId);
    const opened = await withTenantTx(deps.pool, ctx, async (tx) => {
      const customerId = await shopperOf(tx, c, ctx.now);
      // Ownership check: the only guard against paying (or probing) someone else's order.
      if ((await ports.order(tx, { ...ctx, customerId }, id)) === undefined) return undefined;
      return { customerId, paymentId: await ports.openPayment(tx, { ...ctx, customerId }, id) };
    });
    if (opened === undefined) return c.json(NOT_FOUND, 404);
    const redirectUrl = await ports.paymentRedirect(
      deps.pool,
      { ...ctx, customerId: opened.customerId },
      opened.paymentId,
      returnUrl,
      c.get("logger"),
    );
    if (redirectUrl === undefined)
      throw new DomainError(
        "CONFLICT",
        "Online payment is unavailable right now. Try again, or pay at pickup.",
      );
    return c.json({ redirectUrl }, 200);
  });
}

/**
 * The shopper's order page on the store host they used (already resolved to this tenant); server-built, never taken
 * from the body. Undefined for a host that is not a plain name with an optional port.
 */
export function returnUrlFor(rawHost: string, orderId: string): string | undefined {
  const m = /^([a-z0-9.-]{1,253}?)\.?(:\d{1,5})?$/.exec(rawHost.trim().toLowerCase());
  if (m === null) return undefined;
  const name = m[1] ?? "";
  const local = name === "localhost" || name === "127.0.0.1" || name.endsWith(".localhost");
  // Only a local dev store keeps its port; a public store is always on https's default port.
  return local ? `http://${name}${m[2] ?? ""}/o/${orderId}` : `https://${name}/o/${orderId}`;
}
