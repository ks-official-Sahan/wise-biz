import { fromBase64 } from "@wise-biz/sync";

import type { ReceiptBlock } from "@wise-biz/receipt";
import type { Queryable } from "@wise-biz/sync";

/** What the till applies from the console's receipt template. */
export interface ReceiptLayout {
  readonly width: 58 | 80;
  readonly invoicePrefix: string;
  readonly footer?: readonly string[];
  /** Paper order; absent prints the fixed layout. */
  readonly blocks?: readonly ReceiptBlock[];
}

const TYPES = new Set<string>([
  "logo",
  "business",
  "sale-info",
  "lines",
  "totals",
  "payments",
  "text",
  "qr",
  "barcode",
] satisfies ReceiptBlock["type"][]);
const ALIGNS = new Set<unknown>(["left", "center", "right"]);

/** Keeps the blocks this till can print; a newer console's unknown block is skipped, not fatal. */
const blocksOf = (raw: unknown): ReceiptBlock[] => {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((b: unknown) => {
    if (typeof b !== "object" || b === null) return [];
    const { type, text, align } = b as Record<string, unknown>;
    if (typeof type !== "string" || !TYPES.has(type)) return [];
    return [
      {
        type: type as ReceiptBlock["type"],
        ...(typeof text === "string" ? { text: text.slice(0, 200) } : {}),
        ...(ALIGNS.has(align) ? { align: align as NonNullable<ReceiptBlock["align"]> } : {}),
      },
    ];
  });
};

const PLAIN: ReceiptLayout = { width: 80, invoicePrefix: "" };

interface Synced {
  readonly branchId: string | null;
  readonly paper: "58" | "80";
  readonly invoicePrefix: string;
  readonly footerText: string;
  readonly blocks: ReceiptBlock[];
}

const parse = (payload: string): Synced | undefined => {
  try {
    const p = JSON.parse(payload) as Partial<Record<keyof Synced, unknown>>;
    if (p.paper !== "58" && p.paper !== "80") return undefined;
    if (typeof p.invoicePrefix !== "string" || typeof p.footerText !== "string") return undefined;
    if (p.branchId !== null && typeof p.branchId !== "string") return undefined;
    return {
      branchId: p.branchId,
      paper: p.paper,
      invoicePrefix: p.invoicePrefix,
      footerText: p.footerText,
      blocks: blocksOf(p.blocks),
    };
  } catch {
    return undefined;
  }
};

/** The branch override wins, then the business default; nothing usable prints the plain 80 mm receipt. */
export function pickReceiptTemplate(payloads: readonly string[], branchId: string): ReceiptLayout {
  const rows = payloads.flatMap((p) => parse(p) ?? []);
  const t = rows.find((r) => r.branchId === branchId) ?? rows.find((r) => r.branchId === null);
  if (t === undefined) return PLAIN;
  const footer = t.footerText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return {
    width: t.paper === "58" ? 58 : 80,
    invoicePrefix: t.invoicePrefix,
    ...(footer.length === 0 ? {} : { footer }),
    ...(t.blocks.length === 0 ? {} : { blocks: t.blocks }),
  };
}

/** Reads the synced templates (one per branch override plus the default: a handful of rows). */
export async function loadReceiptTemplate(db: Queryable, branchId: string): Promise<ReceiptLayout> {
  const rows = await db.all<{ payload: string }>(
    "SELECT payload FROM entities WHERE dataset = 'receipt_template' AND entity = 'receipt_template'",
  );
  return pickReceiptTemplate(
    rows.map((r) => r.payload),
    branchId,
  );
}

/** Print width in dots: 384 on 58 mm paper, 576 on 80 mm. */
const DOTS = { 58: 384, 80: 576 } as const;
const MAX_ROWS = 240;

/**
 * The synced receipt logo as GS v 0 bytes (header + rows), or undefined when absent, malformed or wider than the
 * paper: a bad logo prints a receipt without it, never a garbled one.
 */
export function pickReceiptLogo(
  payload: string | undefined,
  paper: 58 | 80,
): Uint8Array | undefined {
  if (payload === undefined) return undefined;
  try {
    const { width, height, bits } = JSON.parse(payload) as Record<string, unknown>;
    if (typeof width !== "number" || typeof height !== "number" || typeof bits !== "string")
      return undefined;
    if (!Number.isInteger(width) || width < 8 || width % 8 !== 0 || width > DOTS[paper])
      return undefined;
    if (!Number.isInteger(height) || height < 1 || height > MAX_ROWS) return undefined;
    const rows = fromBase64(bits);
    const perRow = width / 8;
    if (rows.length !== perRow * height) return undefined;
    const out = new Uint8Array(8 + rows.length);
    out.set([0x1d, 0x76, 0x30, 0, perRow & 0xff, perRow >> 8, height & 0xff, height >> 8]);
    out.set(rows, 8);
    return out;
  } catch {
    return undefined;
  }
}

/** Reads the one synced receipt logo row for the tenant. */
export async function loadReceiptLogo(
  db: Queryable,
  paper: 58 | 80,
): Promise<Uint8Array | undefined> {
  const rows = await db.all<{ payload: string }>(
    "SELECT payload FROM entities WHERE dataset = 'theme' AND entity = 'receipt_logo' AND entity_id = 'tenant'",
  );
  return pickReceiptLogo(rows[0]?.payload, paper);
}
