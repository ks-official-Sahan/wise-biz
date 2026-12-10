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
