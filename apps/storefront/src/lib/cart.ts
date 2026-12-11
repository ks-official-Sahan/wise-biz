/**
 * Cart math, pure. The cart lives in the shopper's browser (localStorage); prices in it are what the page showed and
 * the API reprices every line when the order is placed. Limits mirror the API's ShopperOrderSchema.
 */
export const MAX_QTY = 999;
export const MAX_LINES = 100;

export interface CartLine {
  readonly variantId: string;
  readonly productId: string;
  /** "Product · Variant", or the product name when it has one variant. */
  readonly name: string;
  readonly priceMinor: number;
  readonly currency: string;
  readonly qty: number;
}

export type Cart = readonly CartLine[];

const clampQty = (n: number): number => Math.min(MAX_QTY, Math.max(1, Math.trunc(n)));

/** Adds `qty` of a variant, merging with an existing line. A full cart refuses new lines (returns it unchanged). */
export function addLine(cart: Cart, line: Omit<CartLine, "qty">, qty = 1): Cart {
  const hit = cart.find((l) => l.variantId === line.variantId);
  if (hit !== undefined) return setQty(cart, line.variantId, hit.qty + qty);
  if (cart.length >= MAX_LINES) return cart;
  return [...cart, { ...line, qty: clampQty(qty) }];
}

/** Sets a line's quantity; zero or less removes it. */
export function setQty(cart: Cart, variantId: string, qty: number): Cart {
  if (!Number.isFinite(qty) || qty < 1) return cart.filter((l) => l.variantId !== variantId);
  return cart.map((l) => (l.variantId === variantId ? { ...l, qty: clampQty(qty) } : l));
}

export const itemCount = (cart: Cart): number => cart.reduce((n, l) => n + l.qty, 0);

/** Integer minor units; lines in another currency (the store switched) are left out, see `sameCurrency`. */
export const subtotalMinor = (cart: Cart, currency: string): number =>
  cart.reduce((sum, l) => (l.currency === currency ? sum + l.priceMinor * l.qty : sum), 0);

/** Drops lines priced in another currency than the store's current one. */
export const sameCurrency = (cart: Cart, currency: string): Cart =>
  cart.filter((l) => l.currency === currency);

/** The API order body. */
export const orderLines = (cart: Cart): { variantId: string; qty: number }[] =>
  cart.map((l) => ({ variantId: l.variantId, qty: l.qty }));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isLine(v: unknown): v is CartLine {
  if (typeof v !== "object" || v === null) return false;
  const l = v as Record<string, unknown>;
  return (
    typeof l.variantId === "string" &&
    UUID.test(l.variantId) &&
    typeof l.productId === "string" &&
    UUID.test(l.productId) &&
    typeof l.name === "string" &&
    typeof l.currency === "string" &&
    Number.isSafeInteger(l.priceMinor) &&
    Number.isSafeInteger(l.qty) &&
    (l.qty as number) >= 1 &&
    (l.qty as number) <= MAX_QTY
  );
}

/** Reads stored JSON defensively: storage is user-editable, so bad lines are dropped, not trusted. */
export function parseCart(raw: string | null): Cart {
  if (raw === null) return [];
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    const seen = new Set<string>();
    return v
      .filter(isLine)
      .filter((l) => !seen.has(l.variantId) && seen.add(l.variantId))
      .slice(0, MAX_LINES);
  } catch {
    return [];
  }
}
