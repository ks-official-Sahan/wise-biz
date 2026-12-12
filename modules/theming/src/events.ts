import { defineEvent } from "@wise-biz/contracts";
import { z } from "zod";

/** One topic keyed by tenant: a publish and the receipt change that follows arrive in order. */
export const THEMING_TOPIC = "theming";

/** The sync feed and live terminals pick this up: the theme document itself rides in `input`. */
export const ThemePublishedV1 = defineEvent(
  "theming.theme.published",
  1,
  z.object({
    themeId: z.string(),
    version: z.number().int().min(1),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
  }),
);

/** `template` is additive (older events lack it): terminals print with it, so it rides in full. */
export const ReceiptTemplateChangedV1 = defineEvent(
  "theming.receipt_template.changed",
  1,
  z.object({
    templateId: z.string(),
    branchId: z.string().nullable(),
    version: z.number().int().min(1),
    template: z
      .object({
        paper: z.enum(["58", "80"]),
        invoicePrefix: z.string(),
        footerText: z.string(),
        blocks: z.array(z.record(z.string(), z.unknown())),
      })
      .optional(),
  }),
);

export const CardTemplateChangedV1 = defineEvent(
  "theming.card_template.changed",
  1,
  z.object({ templateId: z.string(), version: z.number().int().min(1) }),
);

/** The receipt raster rides in full (a till prints it offline); light and dark are object keys. */
export const LogoChangedV1 = defineEvent(
  "theming.logo.changed",
  1,
  z.object({
    logoId: z.string(),
    version: z.number().int().min(1),
    light: z.string().nullable(),
    dark: z.string().nullable(),
    receipt: z
      .object({ width: z.number().int(), height: z.number().int(), bits: z.string() })
      .nullable(),
  }),
);

/** The body font override; null key means back to the curated theme font. */
export const FontChangedV1 = defineEvent(
  "theming.font.changed",
  1,
  z.object({ fontId: z.string(), version: z.number().int().min(1), key: z.string().nullable() }),
);

export const THEMING_EVENTS = [
  ThemePublishedV1,
  ReceiptTemplateChangedV1,
  CardTemplateChangedV1,
  LogoChangedV1,
  FontChangedV1,
] as const;
