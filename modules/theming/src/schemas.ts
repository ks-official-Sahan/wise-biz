import { ThemeInputSchema } from "@wise-biz/theme";
import { z } from "zod";

const uuid7 = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "UUIDv7");

export const ThemeVersionSchema = z
  .object({
    id: z.string(),
    version: z.number().int().nullable(),
    status: z.enum(["draft", "published", "archived"]),
    name: z.string(),
    input: ThemeInputSchema,
    createdAt: z.string(),
    publishedAt: z.string().nullable(),
  })
  .meta({ id: "ThemeVersion" });

export const ThemeStateSchema = z
  .object({ published: ThemeVersionSchema.nullable(), draft: ThemeVersionSchema.nullable() })
  .meta({ id: "ThemeState" });

export const SaveDraftSchema = z.object({ input: ThemeInputSchema }).meta({ id: "SaveThemeDraft" });

/** Publishing takes the stored draft, so the body is empty. */
export const PublishSchema = z.object({}).meta({ id: "PublishTheme" });

export const VersionsSchema = z
  .object({ versions: z.array(ThemeVersionSchema) })
  .meta({ id: "ThemeVersions" });

export const RestoreSchema = z
  .object({ version: z.number().int().min(1) })
  .meta({ id: "RestoreThemeVersion" });

// --- Receipt template ---

/** The blocks a receipt is made of. The order in the array is the order on the paper. */
export const BLOCK_TYPES = [
  "logo",
  "business",
  "sale-info",
  "lines",
  "totals",
  "payments",
  "text",
  "qr",
  "barcode",
] as const;

export const ReceiptBlockSchema = z.strictObject({
  type: z.enum(BLOCK_TYPES),
  /** Free text for a `text` block. */
  text: z.string().max(200).optional(),
  align: z.enum(["left", "center", "right"]).optional(),
});

export const ReceiptTemplateSchema = z
  .object({
    id: z.string(),
    branchId: z.string().nullable(),
    version: z.number().int(),
    paper: z.enum(["58", "80"]),
    invoicePrefix: z.string(),
    footerText: z.string(),
    blocks: z.array(ReceiptBlockSchema),
    updatedAt: z.string(),
  })
  .meta({ id: "ReceiptTemplate" });

export const SaveReceiptTemplateSchema = z
  .object({
    branchId: uuid7.nullable().optional(),
    /** The version the editor loaded; a different stored version means someone else saved first. */
    version: z.number().int().min(1).optional(),
    paper: z.enum(["58", "80"]),
    invoicePrefix: z
      .string()
      .regex(/^[A-Z0-9-]{0,8}$/, "Up to 8 capital letters, digits or dashes."),
    footerText: z.string().max(200),
    blocks: z
      .array(ReceiptBlockSchema)
      .min(1)
      .max(30)
      .refine((b) => b.some((x) => x.type === "lines"), "A receipt needs the items block.")
      .refine((b) => b.some((x) => x.type === "totals"), "A receipt needs the totals block."),
  })
  .meta({ id: "SaveReceiptTemplate" });

export const ReceiptQuerySchema = z.object({ branchId: uuid7.optional() });

export const ReceiptTemplatesSchema = z
  .object({ templates: z.array(ReceiptTemplateSchema) })
  .meta({ id: "ReceiptTemplates" });

/** Loyalty card blocks. `code` prints the WBC1 card code as a QR or Code128; `number` prints it as text. */
export const CARD_BLOCK_TYPES = [
  "logo",
  "business",
  "name",
  "number",
  "code",
  "tier",
  "text",
] as const;

export const CardBlockSchema = z.strictObject({
  type: z.enum(CARD_BLOCK_TYPES),
  /** Free text for a `text` block; a CR80 card has room for little. */
  text: z.string().max(80).optional(),
  align: z.enum(["left", "center", "right"]).optional(),
});

const cardSide = z.array(CardBlockSchema).max(8);

export const CardTemplateSchema = z
  .object({
    id: z.string(),
    version: z.number().int(),
    code: z.enum(["qr", "code128"]),
    front: z.array(CardBlockSchema),
    back: z.array(CardBlockSchema),
    updatedAt: z.string(),
  })
  .meta({ id: "CardTemplate" });

export const SaveCardTemplateSchema = z
  .object({
    /** The version the designer loaded; a different stored version means someone else saved first. */
    version: z.number().int().min(1).optional(),
    code: z.enum(["qr", "code128"]),
    front: cardSide,
    back: cardSide,
  })
  .refine(
    (t) => [...t.front, ...t.back].some((b) => b.type === "code"),
    "A card needs the scannable code on one side.",
  )
  .meta({ id: "SaveCardTemplate" });

export const CardTemplateStateSchema = z
  .object({ template: CardTemplateSchema.nullable() })
  .meta({ id: "CardTemplateState" });

export const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
/** Widest printhead (80 mm paper); a 58 mm till prints 384 dots, so the console sends at most that for both. */
export const MAX_RECEIPT_DOTS = 576;
export const MAX_RECEIPT_ROWS = 240;

/** No SVG: it would run script on the public receipt page. */
export const LogoUploadSchema = z
  .strictObject({
    variant: z.enum(["light", "dark"]),
    contentType: z.enum(LOGO_TYPES),
    bytes: z.number().int().min(1).max(MAX_LOGO_BYTES),
  })
  .meta({ id: "LogoUpload" });

export const LogoUploadedSchema = z
  .object({
    key: z.string(),
    method: z.literal("PUT"),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
  })
  .meta({ id: "LogoUploaded" });

/** Packed 1-bit rows, MSB first (ESC/POS raster order), base64. Its byte length must match width x height. */
export const ReceiptLogoSchema = z
  .strictObject({
    width: z.number().int().min(8).max(MAX_RECEIPT_DOTS).multipleOf(8),
    height: z.number().int().min(1).max(MAX_RECEIPT_ROWS),
    bits: z.base64().max(Math.ceil((MAX_RECEIPT_DOTS * MAX_RECEIPT_ROWS) / 8 / 3) * 4),
  })
  .refine(
    (r) => Buffer.from(r.bits, "base64").length === (r.width / 8) * r.height,
    "The raster does not match its width and height.",
  );

const logoKey = z.string().max(200).nullable();

export const SaveLogoSchema = z
  .strictObject({
    /** The version the designer loaded; absent for the first save. */
    version: z.number().int().min(1).optional(),
    light: logoKey,
    dark: logoKey,
    receipt: ReceiptLogoSchema.nullable(),
  })
  .meta({ id: "SaveLogo" });

export const LogoSchema = z
  .object({
    id: z.string(),
    version: z.number().int(),
    light: z.string().nullable(),
    dark: z.string().nullable(),
    receipt: z.object({ width: z.number(), height: z.number(), bits: z.string() }).nullable(),
    updatedAt: z.string(),
  })
  .meta({ id: "Logo" });

export const LogoStateSchema = z.object({ logo: LogoSchema.nullable() }).meta({ id: "LogoState" });

export const MAX_FONT_BYTES = 2 * 1024 * 1024;

/** Served type per format: WOFF2 for browsers and desktop, TTF or OTF for iOS and Android tills (ADR 0034). */
export const FONT_TYPES = { woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf" } as const;
export type FontFormat = keyof typeof FONT_TYPES;

export const FontUploadSchema = z
  .strictObject({
    bytes: z.number().int().min(1).max(MAX_FONT_BYTES),
    format: z.enum(["woff2", "ttf", "otf"]).default("woff2"),
  })
  .meta({ id: "FontUpload" });

/** A key saves only with a display name and the owner's licence confirmation; a null key clears the font. */
export const SaveFontSchema = z
  .strictObject({
    /** The version the designer loaded; absent for the first save. */
    version: z.number().int().min(1).optional(),
    key: z.string().max(200).nullable(),
    /** Shown in the console only; emitted CSS always uses a fixed family name. */
    name: z.string().trim().min(1).max(60).nullable(),
    licenceConfirmed: z.boolean().optional(),
  })
  .refine(
    (f) => f.key === null || (f.name !== null && f.licenceConfirmed === true),
    "Name the font and confirm you hold a licence to use it.",
  )
  .meta({ id: "SaveFont" });

export const FontSchema = z
  .object({
    id: z.string(),
    version: z.number().int(),
    key: z.string().nullable(),
    name: z.string().nullable(),
    licenceConfirmedAt: z.string().nullable(),
    updatedAt: z.string(),
  })
  .meta({ id: "Font" });

export const FontStateSchema = z.object({ font: FontSchema.nullable() }).meta({ id: "FontState" });
