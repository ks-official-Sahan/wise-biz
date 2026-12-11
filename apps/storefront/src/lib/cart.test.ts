import { describe, expect, it } from "vitest";

import {
  addLine,
  itemCount,
  MAX_LINES,
  orderLines,
  parseCart,
  sameCurrency,
  setQty,
  subtotalMinor,
} from "./cart.ts";

const A = "0190a0b0-0000-7000-8000-00000000000a";
const B = "0190a0b0-0000-7000-8000-00000000000b";
const P = "0190a0b0-0000-7000-8000-0000000000ff";
const tea = { variantId: A, productId: P, name: "Tea", priceMinor: 450, currency: "LKR" };
const mug = { variantId: B, productId: P, name: "Mug", priceMinor: 1200, currency: "LKR" };

describe("cart", () => {
  it("adds, merges and totals in minor units", () => {
    const cart = addLine(addLine(addLine([], tea), mug, 2), tea);
    expect(cart.map((l) => [l.name, l.qty])).toEqual([
      ["Tea", 2],
      ["Mug", 2],
    ]);
    expect(itemCount(cart)).toBe(4);
    expect(subtotalMinor(cart, "LKR")).toBe(3300);
    expect(orderLines(cart)).toEqual([
      { variantId: A, qty: 2 },
      { variantId: B, qty: 2 },
    ]);
  });

  it("clamps quantity to 1..999 and removes at zero", () => {
    const cart = addLine([], tea);
    expect(setQty(cart, A, 5000)[0]?.qty).toBe(999);
    expect(setQty(cart, A, 2.7)[0]?.qty).toBe(2);
    expect(setQty(cart, A, 0)).toEqual([]);
    expect(setQty(cart, A, Number.NaN)).toEqual([]);
  });

  it("refuses a new line past the limit but still merges existing ones", () => {
    let cart = addLine([], tea);
    for (let i = 1; i < MAX_LINES; i++)
      cart = addLine(cart, {
        ...mug,
        variantId: `0190a0b0-0000-7000-8000-${String(i).padStart(12, "0")}`,
      });
    expect(cart).toHaveLength(MAX_LINES);
    expect(addLine(cart, { ...mug, variantId: B })).toBe(cart);
    expect(addLine(cart, tea)[0]?.qty).toBe(2);
  });

  it("leaves other-currency lines out of the subtotal", () => {
    const cart = addLine(addLine([], tea), { ...mug, currency: "USD" });
    expect(subtotalMinor(cart, "LKR")).toBe(450);
    expect(sameCurrency(cart, "LKR").map((l) => l.name)).toEqual(["Tea"]);
  });
});

describe("parseCart", () => {
  it("keeps valid lines and drops bad, duplicate or tampered ones", () => {
    const raw = JSON.stringify([
      { ...tea, qty: 1 },
      { ...tea, qty: 3 },
      { ...mug, qty: 0 },
      { ...mug, qty: 1, priceMinor: 1.5 },
      { ...mug, variantId: "x", qty: 1 },
      null,
    ]);
    expect(parseCart(raw)).toEqual([{ ...tea, qty: 1 }]);
  });
  it("treats missing or malformed storage as empty", () => {
    expect(parseCart(null)).toEqual([]);
    expect(parseCart("{")).toEqual([]);
    expect(parseCart('{"a":1}')).toEqual([]);
  });
});
