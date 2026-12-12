/** Response shapes of the public storefront API (modules/storefront/src/http.ts). */
export type Availability = "in" | "low" | "out";

export interface Store {
  readonly name: string;
  readonly currency: string;
  readonly theme: unknown;
  readonly subdomain: string;
  /** Online ordering is on and a pickup branch is set. */
  readonly checkout: boolean;
}

export interface Category {
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
}

export interface ProductImage {
  readonly variantId: string | null;
  readonly alt: string;
  readonly src: { readonly 128: string; readonly 512: string; readonly 1024: string };
}

export interface Variant {
  readonly id: string;
  readonly name: string;
  readonly sku: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly priceMinor: number | null;
  readonly availability: Availability | null;
}

export interface Product {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly categoryId: string | null;
  readonly updatedAt: string;
  readonly images: readonly ProductImage[];
  readonly fromPriceMinor: number | null;
  readonly variants: readonly Variant[];
}

export interface ProductPage {
  readonly items: readonly Product[];
  readonly next: string | null;
}

/** A shopper's own order (modules/storefront/src/ports.ts SfOrder). */
export interface Order {
  readonly id: string;
  readonly orderRef: string;
  readonly status: string;
  readonly currency: string;
  readonly discountMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
  /** Settled so far (online payments); the balance is totalMinor - paidMinor. */
  readonly paidMinor: number;
  /** The server's word on whether "Pay online" can open a gateway page now. */
  readonly payOnline: boolean;
  readonly createdAt: string;
  readonly lines: readonly {
    readonly variantId: string;
    readonly name: string;
    readonly qty: string;
    readonly unitPriceMinor: number;
    readonly totalMinor: number;
  }[];
}
