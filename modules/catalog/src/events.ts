import { defineEvent } from "@wise-biz/contracts";
import { z } from "zod";

/** events.md: one topic, keyed by tenant, so a product's events and its variants' events stay in order. */
export const CATALOG_TOPIC = "catalog";

const names = z.array(z.string());

/** Product fields that search and the POS cache show next to every variant. */
export const ProductUpsertedV1 = defineEvent(
  "catalog.product.upserted",
  1,
  z.object({
    productId: z.string(),
    name: z.string(),
    categoryId: z.string().nullable(),
    /** Category names root..leaf at the time of the change (consumers never read catalog tables). */
    categoryPath: names,
    tags: names,
    archived: z.boolean(),
  }),
);

/** Self-sufficient: the search projection indexes a variant from this payload alone (modules never share tables). */
export const VariantUpsertedV1 = defineEvent(
  "catalog.variant.upserted",
  1,
  z.object({
    productId: z.string(),
    variantId: z.string(),
    productName: z.string(),
    name: z.string(),
    sku: z.string(),
    barcodes: names,
    unitId: z.string().nullable(),
    taxCategory: z.string(),
    tracksBatches: z.boolean(),
    categoryPath: names,
    /** Category ids root..leaf (promotions target categories by id; pricing keeps them per variant). */
    categoryIds: names,
    tags: names,
    archived: z.boolean(),
  }),
);

export const VariantArchivedV1 = defineEvent(
  "catalog.variant.archived",
  1,
  z.object({ productId: z.string(), variantId: z.string() }),
);

/** The full code set after the change, plus what moved, so a POS barcode map can apply it without a refetch. */
export const BarcodeChangedV1 = defineEvent(
  "catalog.barcode.changed",
  1,
  z.object({
    productId: z.string(),
    variantId: z.string(),
    codes: names,
    added: names,
    removed: names,
  }),
);

/** The whole label layout list after a change; tills decode in-store EAN-13 labels with it (no refetch). */
export const BarcodeRulesUpdatedV1 = defineEvent(
  "catalog.barcode_rules.updated",
  1,
  z.object({
    rules: z.array(
      z.object({
        prefix: z.string(),
        itemDigits: z.number().int(),
        valueDigits: z.number().int(),
        kind: z.enum(["weight_g", "price_minor", "qty"]),
      }),
    ),
    version: z.number().int().min(1),
  }),
);

/** Starts (or resumes) an import job in the workers (ADR 0012). */
export const ImportRequestedV1 = defineEvent(
  "catalog.import.requested",
  1,
  z.object({ importId: z.string() }),
);

export const CATALOG_EVENTS = [
  ProductUpsertedV1,
  VariantUpsertedV1,
  VariantArchivedV1,
  BarcodeChangedV1,
  BarcodeRulesUpdatedV1,
  ImportRequestedV1,
] as const;
