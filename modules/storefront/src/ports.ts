import type { TxHandle } from "@wise-biz/db";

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
export interface StorefrontPorts {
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
}
