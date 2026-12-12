import type { TxHandle } from "@wise-biz/db";
import type pg from "pg";

export interface SfImage {
  readonly variantId: string | null;
  readonly alt: string | null;
  /** Absolute URLs per width. */
  readonly src: { readonly 128: string; readonly 512: string; readonly 1024: string };
}

export interface SfVariant {
  readonly id: string;
  readonly name: string;
  readonly sku: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

/** A non-archived product with its non-archived variants. */
export interface SfProduct {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly categoryId: string | null;
  readonly updatedAt: string;
  readonly variants: readonly SfVariant[];
  readonly images: readonly SfImage[];
}

/**
 * What the storefront reads from other modules. Implemented in apps/api (modules never import each other); every
 * call runs inside the caller's tenant transaction, so RLS scopes it.
 */
export interface StorefrontPorts extends CheckoutPorts {
  store(
    tx: TxHandle,
    tenantId: string,
  ): Promise<
    | {
        name: string;
        currency: string;
        /** The published theme input (public brand tokens), or null for the platform default. */
        theme: unknown;
      }
    | undefined
  >;
  categories(
    tx: TxHandle,
    tenantId: string,
  ): Promise<readonly { id: string; parentId: string | null; name: string }[]>;
  products(
    tx: TxHandle,
    tenantId: string,
    q: { after?: string; limit: number; categoryId?: string },
  ): Promise<{ products: readonly SfProduct[]; next: string | null }>;
  product(tx: TxHandle, tenantId: string, id: string): Promise<SfProduct | undefined>;
  /** Shopper search: best-matching non-archived products first, at most `limit`. */
  search(tx: TxHandle, tenantId: string, q: string, limit: number): Promise<readonly SfProduct[]>;
  /** Default price list's price per variant, minor units; variants without a price are absent. One query. */
  prices(
    tx: TxHandle,
    tenantId: string,
    variantIds: readonly string[],
    at: Date,
  ): Promise<ReadonlyMap<string, number>>;
  /** Available units (on hand minus reserved) per variant; variants without stock rows are absent. One query. */
  stock(
    tx: TxHandle,
    tenantId: string,
    variantIds: readonly string[],
  ): Promise<ReadonlyMap<string, number>>;
  /** Storefront orders per UTC day from `fromDay` (YYYY-MM-DD), days with none absent. One query (P2-07d). */
  ordersByDay(
    tx: TxHandle,
    tenantId: string,
    fromDay: string,
  ): Promise<readonly { day: string; orders: number }[]>;
}

/** Who is acting in a shopper request: the store's tenant and the request. */
export interface ShopperCtx {
  readonly tenantId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

/** A shopper's own order: no staff, payment, or stock detail. */
export interface SfOrder {
  readonly id: string;
  readonly orderRef: string;
  readonly status: string;
  readonly currency: string;
  readonly discountMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
  /** Settled so far (online or at the counter); the balance is `totalMinor - paidMinor`. */
  readonly paidMinor: number;
  /** True when the shopper can pay the balance online now (gateway takes the currency, order open, balance due). */
  readonly payOnline: boolean;
  readonly createdAt: string;
  readonly lines: readonly {
    readonly variantId: string;
    /** "Product · Variant" as the catalogue names it now; the variant id when it has since been deleted. */
    readonly name: string;
    readonly qty: string;
    readonly unitPriceMinor: number;
    readonly totalMinor: number;
  }[];
}

/** What checkout needs from other modules (P2-07c). Implemented in apps/api next to the read ports. */
export interface CheckoutPorts {
  /** The default price list valid at `at` (the one public prices come from), or undefined if none. */
  checkoutPriceList(
    tx: TxHandle,
    tenantId: string,
    at: Date,
  ): Promise<{ id: string; currency: string } | undefined>;
  /** The customer this verified email belongs to; creates one on first sign-in. */
  shopperCustomer(tx: TxHandle, ctx: ShopperCtx, email: string): Promise<string>;
  /** A pickup order for `customerId`, priced and reserved by the orders module. */
  placeOrder(
    tx: TxHandle,
    ctx: ShopperCtx & { customerId: string },
    input: {
      branchId: string;
      locationId: string;
      priceListId: string;
      notes: string;
      lines: readonly { variantId: string; qty: string }[];
    },
  ): Promise<SfOrder>;
  /** The order if `customerId` placed it, else undefined. */
  order(
    tx: TxHandle,
    ctx: ShopperCtx & { customerId: string },
    id: string,
  ): Promise<SfOrder | undefined>;
  /** Reuses or opens the online payment for the balance of an order the shopper owns. Throws CONFLICT if it cannot. */
  openPayment(
    tx: TxHandle,
    ctx: ShopperCtx & { customerId: string },
    orderId: string,
  ): Promise<string>;
  /** After commit: the gateway's hosted page for the payment, or undefined when the gateway is unavailable. */
  paymentRedirect(
    pool: pg.Pool,
    ctx: ShopperCtx & { customerId: string },
    paymentId: string,
    returnUrl: string,
    log: { error(o: object, m?: string): void },
  ): Promise<string | undefined>;
  /** Sends the sign-in code. Called after the code's transaction commits, never inside it. */
  sendSignInCode(msg: { to: string; code: string; storeName: string }): Promise<void>;
}
