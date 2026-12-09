"use client";

import { useQuery } from "@tanstack/react-query";
import { PLATFORM_THEME } from "@wise-biz/theme";

import { api } from "./api.ts";
import { previewOf, previewVars } from "./branding.ts";

import type { ThemeState } from "./branding.ts";

// ---- shapes (mirror modules/theming/src/schemas.ts) ----

export const CARD_BLOCKS = [
  { type: "logo", label: "Logo" },
  { type: "business", label: "Business name" },
  { type: "name", label: "Customer name" },
  { type: "number", label: "Card number" },
  { type: "code", label: "Scannable code" },
  { type: "tier", label: "Loyalty tier" },
  { type: "text", label: "Free text" },
] as const;
export type CardBlockType = (typeof CARD_BLOCKS)[number]["type"];
export type CardAlign = "left" | "center" | "right";
export interface CardBlock {
  readonly type: CardBlockType;
  readonly text?: string | undefined;
  readonly align?: CardAlign | undefined;
}
export type CardCodeKind = "qr" | "code128";
export interface CardDesign {
  readonly code: CardCodeKind;
  readonly front: readonly CardBlock[];
  readonly back: readonly CardBlock[];
}
export interface CardTemplate extends CardDesign {
  readonly id: string;
  readonly version: number;
  readonly updatedAt: string;
}

export const MAX_SIDE_BLOCKS = 8;
export const MAX_CARD_TEXT = 80;

/** Starting design before the tenant saves one. */
export const DEFAULT_CARD: CardDesign = {
  code: "qr",
  front: [{ type: "logo" }, { type: "name" }, { type: "tier", align: "right" }],
  back: [{ type: "code" }, { type: "number" }, { type: "text", text: "Show at the till" }],
};

export const cardKeys = {
  template: (t: string) => [t, "branding", "card"] as const,
};

export const useCardTemplate = (t: string) =>
  useQuery({
    queryKey: cardKeys.template(t),
    queryFn: ({ signal }) =>
      api<{ template: CardTemplate | null }>("GET", "/v1/theming/card-template", { signal }),
    staleTime: 0,
    select: (d) => d.template,
  });

/** Cards print in the published theme's light colours; the platform theme until one is published. */
export function cardVars(state: ThemeState | undefined): Record<string, string> {
  const resolved = previewOf(state?.published?.input ?? PLATFORM_THEME).resolved;
  return resolved === null ? {} : previewVars(resolved, "light");
}

/** Same rules the server enforces, in the same words, so a save rarely bounces. */
export function cardProblems(d: CardDesign): string[] {
  const out: string[] = [];
  if (![...d.front, ...d.back].some((b) => b.type === "code"))
    out.push("A card needs the scannable code on one side.");
  if (d.front.length > MAX_SIDE_BLOCKS || d.back.length > MAX_SIDE_BLOCKS)
    out.push(`Each side can have at most ${String(MAX_SIDE_BLOCKS)} blocks.`);
  if ([...d.front, ...d.back].some((b) => (b.text?.length ?? 0) > MAX_CARD_TEXT))
    out.push(`Free text is at most ${String(MAX_CARD_TEXT)} characters.`);
  return out;
}

/** Mirrors apps/pos/src/features/loyalty/model/loyalty.ts: the till reads this prefix. Carries no PII. */
export const cardCode = (customerId: string): string => `WBC1:${customerId}`;

/** Readable card number: the last 12 hex digits of the id, in groups of 4. */
export const cardNumber = (customerId: string): string =>
  (customerId.replaceAll("-", "").slice(-12).toUpperCase().match(/.{4}/g) ?? []).join(" ");

// ---- Code128 (set B) ----

// Bar/space widths for values 0..106 (106 = stop).
const WIDTHS =
  "212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 " +
  "122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 " +
  "322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 " +
  "112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 " +
  "331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 " +
  "112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 " +
  "124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 " +
  "411311 113141 114131 311141 411131 211412 211214 211232 2331112";

/** Module strings ("1" bar, "0" space) for every Code128 value. */
export const CODE128_PATTERNS: readonly string[] = WIDTHS.split(" ").map((w) =>
  // Digits only, so code units are safe.
  w
    .split("")
    .map((n, i) => (i % 2 === 0 ? "1" : "0").repeat(Number(n)))
    .join(""),
);

const START_B = 104;
const STOP = 106;

/**
 * Code128B modules for printable ASCII, or null when the text is empty or carries anything else.
 * Feed the result to barRuns() in labels.ts.
 */
export function code128Modules(text: string): string | null {
  if (text === "") return null;
  const values: number[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 32 || c > 126) return null;
    values.push(c - 32);
  }
  let sum = START_B;
  values.forEach((v, i) => (sum += v * (i + 1)));
  return [START_B, ...values, sum % 103, STOP].map((v) => CODE128_PATTERNS[v] ?? "").join("");
}
