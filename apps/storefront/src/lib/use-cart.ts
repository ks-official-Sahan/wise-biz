"use client";

import { useCallback, useSyncExternalStore } from "react";

import { parseCart } from "./cart.ts";

import type { Cart } from "./cart.ts";

const KEY = "sf_cart:v1";
const EMPTY: Cart = [];
const listeners = new Set<() => void>();
let raw: string | null | undefined;
let snapshot: Cart = EMPTY;
/** Set once storage throws (blocked or full): the in-memory cart is then the only copy for this page. */
let memoryOnly = false;

function read(): Cart {
  if (memoryOnly) return snapshot;
  let next: string | null;
  try {
    next = localStorage.getItem(KEY);
  } catch {
    // Storage blocked (privacy settings, sandboxed frame): an empty cart, not a crashed layout.
    memoryOnly = true;
    return snapshot;
  }
  // Same string, same array: useSyncExternalStore needs a stable snapshot.
  if (next !== raw) {
    raw = next;
    snapshot = parseCart(next);
  }
  return snapshot;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  // Other tabs write the same key; keep every open tab's count in step.
  const onStorage = (e: StorageEvent): void => {
    if (e.key === KEY || e.key === null) fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

function write(cart: Cart): void {
  if (!memoryOnly) {
    try {
      if (cart.length === 0) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, JSON.stringify(cart));
    } catch {
      memoryOnly = true;
    }
  }
  // shortcut: storage full or blocked (private mode) keeps the cart in memory only for this page.
  if (memoryOnly) snapshot = cart;
  for (const fn of listeners) fn();
}

/** The shopper's cart and a setter that takes a pure update (see cart.ts). Empty on the server and first paint. */
export function useCart(): readonly [Cart, (update: (cart: Cart) => Cart) => void] {
  const cart = useSyncExternalStore(subscribe, read, () => EMPTY);
  const update = useCallback((fn: (c: Cart) => Cart) => {
    write(fn(read()));
  }, []);
  return [cart, update] as const;
}

/** True after hydration; the cart is unknown before that, so views show a skeleton, not "empty". */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );
}
const noop = (): (() => void) => () => undefined;
