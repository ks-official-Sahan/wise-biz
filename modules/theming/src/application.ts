import { DomainError } from "@wise-biz/errors";
import { PLATFORM_THEME, resolveTheme, validateTheme } from "@wise-biz/theme";

import {
  CardTemplateChangedV1,
  FontChangedV1,
  LogoChangedV1,
  ReceiptTemplateChangedV1,
  THEMING_TOPIC,
  ThemePublishedV1,
} from "./events.ts";

import type {
  FontFormat,
  SaveCardTemplateSchema,
  SaveFontSchema,
  SaveLogoSchema,
  SaveReceiptTemplateSchema,
} from "./schemas.ts";
import type { TxHandle, OutboxEvent } from "@wise-biz/db";
import type { CommandContext, CommandResult } from "@wise-biz/module-kit";
import type { ObjectStore } from "@wise-biz/storage";
import type { ThemeInput } from "@wise-biz/theme";
import type { z } from "zod";

interface ThemeRow {
  id: string;
  version: number | null;
  status: "draft" | "published" | "archived";
  name: string;
  input: ThemeInput;
  created_at: Date;
  published_at: Date | null;
}
const COLUMNS = "id, version, status, name, input, created_at, published_at";

export const toTheme = (r: ThemeRow) => ({
  id: r.id,
  version: r.version,
  status: r.status,
  name: r.name,
  input: r.input,
  createdAt: r.created_at.toISOString(),
  publishedAt: r.published_at === null ? null : r.published_at.toISOString(),
});

/** Two first saves racing hit the unique index: the loser gets the same answer as a stale version. */
export async function raced<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if ((e as { code?: string }).code === "23505")
      throw new DomainError(
        "CONFLICT",
        "Someone else saved at the same time. Reload and try again.",
      );
    throw e;
  }
}

const notFound = (): never => {
  throw new DomainError("NOT_FOUND", "Not found");
};
const one = <T>(rows: readonly T[]): T => {
  const row = rows[0];
  /* v8 ignore next */
  if (row === undefined) throw new Error("internal: expected one row");
  return row;
};

function themingEvent(
  def: { type: string; version: number; parse(v: unknown): { id: string } },
  ctx: CommandContext,
  subject: string,
  data: unknown,
): OutboxEvent {
  const e = def.parse({
    id: ctx.ids.uuidv7(),
    type: def.type,
    version: def.version,
    source: "api/theming",
    tenantId: ctx.tenant.tenantId,
    subject,
    time: ctx.now.toISOString(),
    correlationId: ctx.requestId,
    actor: { type: "user", id: ctx.userId },
    data,
  });
  return {
    id: e.id,
    topic: THEMING_TOPIC,
    key: ctx.tenant.tenantId,
    type: def.type,
    version: def.version,
    payload: e,
  };
}

/** The platform theme layered under the tenant's: the same call the devices make, so the check matches what ships. */
export function contrastIssues(input: ThemeInput) {
  return validateTheme(resolveTheme({ platform: PLATFORM_THEME, tenant: input }));
}

export async function loadTheme(tx: TxHandle, tenantId: string) {
  const r = await tx.query<ThemeRow>(
    `select ${COLUMNS} from theming.themes
      where tenant_id = $1 and status in ('draft', 'published')`,
    [tenantId],
  );
  const find = (s: string) => r.rows.find((x) => x.status === s);
  const published = find("published");
  const draft = find("draft");
  return {
    published: published === undefined ? null : toTheme(published),
    draft: draft === undefined ? null : toTheme(draft),
  };
}

export async function listVersions(tx: TxHandle, tenantId: string) {
  const r = await tx.query<ThemeRow>(
    `select ${COLUMNS} from theming.themes
      where tenant_id = $1 and status <> 'draft'
      order by version desc limit 50`,
    [tenantId],
  );
  return { versions: r.rows.map(toTheme) };
}

/** Save (create or replace) the single draft. A draft may fail contrast: only publishing is blocked. */
export async function saveDraftCommand(
  tx: TxHandle,
  ctx: CommandContext,
  body: { input: ThemeInput },
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const before = await tx.query<ThemeRow>(
    `select ${COLUMNS} from theming.themes where tenant_id = $1 and status = 'draft' for update`,
    [tenantId],
  );
  const input = JSON.stringify(body.input);
  const r =
    before.rows.length === 0
      ? await tx.query<ThemeRow>(
          `insert into theming.themes (id, tenant_id, status, name, input, created_by)
           values ($1, $2, 'draft', $3, $4::jsonb, $5) returning ${COLUMNS}`,
          [ctx.ids.uuidv7(), tenantId, body.input.name, input, ctx.userId],
        )
      : await tx.query<ThemeRow>(
          `update theming.themes set name = $3, input = $4::jsonb
            where tenant_id = $1 and id = $2 returning ${COLUMNS}`,
          [tenantId, one(before.rows).id, body.input.name, input],
        );
  const after = toTheme(one(r.rows));
  return {
    status: 200,
    // A draft is work in progress: nothing downstream may see it until it is published.
    noEvents: true,
    body: after,
    audit: [
      {
        action: "theming.theme.draft_saved",
        entity: "theming.theme",
        entityId: after.id,
        ...(before.rows[0] === undefined ? {} : { before: toTheme(before.rows[0]) }),
        after,
      },
    ],
  };
}

/** Publish the draft: blocked while any colour pair fails contrast. Archives the previous version, emits the event. */
export async function publishCommand(tx: TxHandle, ctx: CommandContext): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const d = await tx.query<ThemeRow>(
    `select ${COLUMNS} from theming.themes where tenant_id = $1 and status = 'draft' for update`,
    [tenantId],
  );
  const draft = d.rows[0] ?? notFound();
  const issues = contrastIssues(draft.input);
  if (issues.length > 0) {
    throw new DomainError("VALIDATION_FAILED", "The theme fails the contrast checks.", {
      fieldErrors: issues.map((i) => ({
        path: `${i.mode}.${i.fg}`,
        message: `${i.fg} on ${i.bg} is ${i.ratio.toFixed(2)}:1, needs ${String(i.required)}:1.`,
      })),
    });
  }
  const prev = await tx.query<{ id: string }>(
    `update theming.themes set status = 'archived'
      where tenant_id = $1 and status = 'published' returning id`,
    [tenantId],
  );
  const next = await tx.query<{ v: number }>(
    `select coalesce(max(version), 0) + 1 as v from theming.themes where tenant_id = $1`,
    [tenantId],
  );
  const r = await tx.query<ThemeRow>(
    `update theming.themes set status = 'published', version = $3, published_at = $4
      where tenant_id = $1 and id = $2 returning ${COLUMNS}`,
    [tenantId, draft.id, one(next.rows).v, ctx.now],
  );
  const after = toTheme(one(r.rows));
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: "theming.theme.published",
        entity: "theming.theme",
        entityId: after.id,
        ...(prev.rows[0] === undefined ? {} : { before: { archivedId: prev.rows[0].id } }),
        after: { id: after.id, version: after.version, name: after.name },
      },
    ],
    events: [
      themingEvent(ThemePublishedV1, ctx, `theme/${after.id}`, {
        themeId: after.id,
        version: after.version,
        name: after.name,
        input: after.input,
      }),
    ],
  };
}

/** Rollback is a draft: copy an older version's design into the draft, then publish it like any other change. */
export async function restoreCommand(
  tx: TxHandle,
  ctx: CommandContext,
  body: { version: number },
): Promise<CommandResult> {
  const src = await tx.query<ThemeRow>(
    `select ${COLUMNS} from theming.themes where tenant_id = $1 and version = $2`,
    [ctx.tenant.tenantId, body.version],
  );
  const from = src.rows[0] ?? notFound();
  return saveDraftCommand(tx, ctx, { input: from.input });
}

// --- Receipt templates ---

interface TemplateRow {
  id: string;
  branch_id: string | null;
  version: number;
  paper: "58" | "80";
  invoice_prefix: string;
  footer_text: string;
  blocks: z.infer<typeof SaveReceiptTemplateSchema>["blocks"];
  updated_at: Date;
}
const TCOLUMNS = "id, branch_id, version, paper, invoice_prefix, footer_text, blocks, updated_at";
const toTemplate = (r: TemplateRow) => ({
  id: r.id,
  branchId: r.branch_id,
  version: r.version,
  paper: r.paper,
  invoicePrefix: r.invoice_prefix,
  footerText: r.footer_text,
  blocks: r.blocks,
  updatedAt: r.updated_at.toISOString(),
});

export async function loadTemplates(tx: TxHandle, tenantId: string, branchId?: string) {
  const r = await tx.query<TemplateRow>(
    `select ${TCOLUMNS} from theming.receipt_templates
      where tenant_id = $1 and (branch_id is null or branch_id = $2::uuid)
      order by branch_id nulls first`,
    [tenantId, branchId ?? null],
  );
  return { templates: r.rows.map(toTemplate) };
}

/** Create or replace the template of one scope (the business default, or one branch), with an optimistic version. */
export async function saveTemplateCommand(
  tx: TxHandle,
  ctx: CommandContext,
  body: z.infer<typeof SaveReceiptTemplateSchema>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const branchId = body.branchId ?? null;
  const cur = await tx.query<TemplateRow>(
    `select ${TCOLUMNS} from theming.receipt_templates
      where tenant_id = $1 and branch_id is not distinct from $2::uuid for update`,
    [tenantId, branchId],
  );
  const existing = cur.rows[0];
  // Replacing needs the version the editor loaded: a save without one would silently overwrite someone else's work.
  if (existing !== undefined && body.version !== existing.version)
    throw new DomainError("CONFLICT", "Someone else changed this receipt. Reload and try again.");
  const blocks = JSON.stringify(body.blocks);
  const r =
    existing === undefined
      ? await tx.query<TemplateRow>(
          `insert into theming.receipt_templates
             (id, tenant_id, branch_id, paper, invoice_prefix, footer_text, blocks, updated_by, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9) returning ${TCOLUMNS}`,
          [
            ctx.ids.uuidv7(),
            tenantId,
            branchId,
            body.paper,
            body.invoicePrefix,
            body.footerText,
            blocks,
            ctx.userId,
            ctx.now,
          ],
        )
      : await tx.query<TemplateRow>(
          `update theming.receipt_templates
              set version = version + 1, paper = $3, invoice_prefix = $4, footer_text = $5,
                  blocks = $6::jsonb, updated_by = $7, updated_at = $8
            where tenant_id = $1 and id = $2 returning ${TCOLUMNS}`,
          [
            tenantId,
            existing.id,
            body.paper,
            body.invoicePrefix,
            body.footerText,
            blocks,
            ctx.userId,
            ctx.now,
          ],
        );
  const after = toTemplate(one(r.rows));
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: "theming.receipt_template.saved",
        entity: "theming.receipt_template",
        entityId: after.id,
        ...(existing === undefined ? {} : { before: toTemplate(existing) }),
        after,
      },
    ],
    events: [
      themingEvent(ReceiptTemplateChangedV1, ctx, `receipt-template/${after.id}`, {
        templateId: after.id,
        branchId: after.branchId,
        version: after.version,
        template: {
          paper: after.paper,
          invoicePrefix: after.invoicePrefix,
          footerText: after.footerText,
          blocks: after.blocks,
        },
      }),
    ],
  };
}

interface CardRow {
  id: string;
  version: number;
  code: "qr" | "code128";
  front: z.infer<typeof SaveCardTemplateSchema>["front"];
  back: z.infer<typeof SaveCardTemplateSchema>["back"];
  updated_at: Date;
}
const CCOLUMNS = "id, version, code, front, back, updated_at";
const toCard = (r: CardRow) => ({
  id: r.id,
  version: r.version,
  code: r.code,
  front: r.front,
  back: r.back,
  updatedAt: r.updated_at.toISOString(),
});

export async function loadCardTemplate(tx: TxHandle, tenantId: string) {
  const r = await tx.query<CardRow>(
    `select ${CCOLUMNS} from theming.card_templates where tenant_id = $1`,
    [tenantId],
  );
  const row = r.rows[0];
  return { template: row === undefined ? null : toCard(row) };
}

/** Create or replace the business loyalty card design, with an optimistic version. */
export async function saveCardTemplateCommand(
  tx: TxHandle,
  ctx: CommandContext,
  body: z.infer<typeof SaveCardTemplateSchema>,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const cur = await tx.query<CardRow>(
    `select ${CCOLUMNS} from theming.card_templates where tenant_id = $1 for update`,
    [tenantId],
  );
  const existing = cur.rows[0];
  if (existing !== undefined && body.version !== existing.version)
    throw new DomainError("CONFLICT", "Someone else changed this card. Reload and try again.");
  const front = JSON.stringify(body.front);
  const back = JSON.stringify(body.back);
  const r =
    existing === undefined
      ? await tx.query<CardRow>(
          `insert into theming.card_templates (id, tenant_id, code, front, back, updated_by, updated_at)
           values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7) returning ${CCOLUMNS}`,
          [ctx.ids.uuidv7(), tenantId, body.code, front, back, ctx.userId, ctx.now],
        )
      : await tx.query<CardRow>(
          `update theming.card_templates
              set version = version + 1, code = $3, front = $4::jsonb, back = $5::jsonb,
                  updated_by = $6, updated_at = $7
            where tenant_id = $1 and id = $2 returning ${CCOLUMNS}`,
          [tenantId, existing.id, body.code, front, back, ctx.userId, ctx.now],
        );
  const after = toCard(one(r.rows));
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: "theming.card_template.saved",
        entity: "theming.card_template",
        entityId: after.id,
        ...(existing === undefined ? {} : { before: toCard(existing) }),
        after,
      },
    ],
    events: [
      themingEvent(CardTemplateChangedV1, ctx, `card-template/${after.id}`, {
        templateId: after.id,
        version: after.version,
      }),
    ],
  };
}

interface LogoRow {
  id: string;
  version: number;
  light_key: string | null;
  dark_key: string | null;
  receipt: z.infer<typeof SaveLogoSchema>["receipt"];
  updated_at: Date;
}
const LCOLUMNS = "id, version, light_key, dark_key, receipt, updated_at";
const toLogo = (r: LogoRow) => ({
  id: r.id,
  version: r.version,
  light: r.light_key,
  dark: r.dark_key,
  receipt: r.receipt,
  updatedAt: r.updated_at.toISOString(),
});

export async function loadLogo(tx: TxHandle, tenantId: string) {
  const r = await tx.query<LogoRow>(`select ${LCOLUMNS} from theming.logos where tenant_id = $1`, [
    tenantId,
  ]);
  const row = r.rows[0];
  return { logo: row === undefined ? null : toLogo(row) };
}

/** The only shape a logo key may have: one the upload route signed for this business. */
export const isLogoKey = (tenantId: string, key: string): boolean =>
  key.startsWith(`tenants/${tenantId}/logo/`) &&
  /^[0-9a-f-]{36}\.(png|jpg|webp)$/.test(key.slice(`tenants/${tenantId}/logo/`.length));

/** Create or replace the business logos, with an optimistic version. A new key must name an uploaded object. */
export async function saveLogoCommand(
  tx: TxHandle,
  ctx: CommandContext,
  body: z.infer<typeof SaveLogoSchema>,
  store: ObjectStore,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  const cur = await tx.query<LogoRow>(
    `select ${LCOLUMNS} from theming.logos where tenant_id = $1 for update`,
    [tenantId],
  );
  const existing = cur.rows[0];
  if (existing !== undefined && body.version !== existing.version)
    throw new DomainError("CONFLICT", "Someone else changed the logo. Reload and try again.");
  for (const [key, before] of [
    [body.light, existing?.light_key],
    [body.dark, existing?.dark_key],
  ] as const) {
    if (key === null || key === before) continue;
    if (!isLogoKey(tenantId, key))
      throw new DomainError("VALIDATION_FAILED", "That logo was not uploaded here.");
    // One small GET per changed key, on a rare admin save: proves the upload finished before tills hear of it.
    const obj = await store.get(key);
    if (obj === null)
      throw new DomainError("VALIDATION_FAILED", "Upload the logo before saving it.");
    await obj.cancel();
  }
  const receipt = body.receipt === null ? null : JSON.stringify(body.receipt);
  const r =
    existing === undefined
      ? await tx.query<LogoRow>(
          `insert into theming.logos (id, tenant_id, light_key, dark_key, receipt, updated_by, updated_at)
           values ($1, $2, $3, $4, $5::jsonb, $6, $7) returning ${LCOLUMNS}`,
          [ctx.ids.uuidv7(), tenantId, body.light, body.dark, receipt, ctx.userId, ctx.now],
        )
      : await tx.query<LogoRow>(
          `update theming.logos
              set version = version + 1, light_key = $3, dark_key = $4, receipt = $5::jsonb,
                  updated_by = $6, updated_at = $7
            where tenant_id = $1 and id = $2 returning ${LCOLUMNS}`,
          [tenantId, existing.id, body.light, body.dark, receipt, ctx.userId, ctx.now],
        );
  const after = toLogo(one(r.rows));
  // The raster stays out of the audit row: it is pixels, not a decision anyone reviews.
  const summary = (l: ReturnType<typeof toLogo>) => ({
    light: l.light,
    dark: l.dark,
    receipt: l.receipt === null ? null : { width: l.receipt.width, height: l.receipt.height },
  });
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: "theming.logo.saved",
        entity: "theming.logo",
        entityId: after.id,
        ...(existing === undefined ? {} : { before: summary(toLogo(existing)) }),
        after: summary(after),
      },
    ],
    events: [
      themingEvent(LogoChangedV1, ctx, `logo/${after.id}`, {
        logoId: after.id,
        version: after.version,
        light: after.light,
        dark: after.dark,
        receipt: after.receipt,
      }),
    ],
  };
}

interface FontRow {
  id: string;
  version: number;
  body_key: string | null;
  name: string | null;
  licence_confirmed_at: Date | null;
  updated_at: Date;
}
const FCOLUMNS = "id, version, body_key, name, licence_confirmed_at, updated_at";
const toFont = (r: FontRow) => ({
  id: r.id,
  version: r.version,
  key: r.body_key,
  name: r.name,
  licenceConfirmedAt: r.licence_confirmed_at?.toISOString() ?? null,
  updatedAt: r.updated_at.toISOString(),
});

export async function loadFont(tx: TxHandle, tenantId: string) {
  const r = await tx.query<FontRow>(`select ${FCOLUMNS} from theming.fonts where tenant_id = $1`, [
    tenantId,
  ]);
  const row = r.rows[0];
  return { font: row === undefined ? null : toFont(row) };
}

/** The format a font key names, when it has the only shape a key may have: one the upload route signed here. */
export function fontKeyFormat(tenantId: string, key: string): FontFormat | null {
  const prefix = `tenants/${tenantId}/font/`;
  if (!key.startsWith(prefix)) return null;
  const m = /^[0-9a-f-]{36}\.(woff2|ttf|otf)$/.exec(key.slice(prefix.length));
  return (m?.[1] as FontFormat | undefined) ?? null;
}

/** The first four bytes each format opens with (TTF: version 1.0, or Apple's "true"). */
const SIGNATURES: Record<FontFormat, readonly string[]> = {
  woff2: ["wOF2"],
  ttf: ["\x00\x01\x00\x00", "true"],
  otf: ["OTTO"],
};

/**
 * The same bytes again when the stream opens with the signature of `format`, else null (the stream is let go).
 * Reads only the first chunks, so a caller may serve the result as it streams.
 */
export async function fontStream(
  stream: ReadableStream<Uint8Array>,
  format: FontFormat,
): Promise<ReadableStream<Uint8Array> | null> {
  const reader = stream.getReader();
  const head: Uint8Array[] = [];
  const sig: number[] = [];
  try {
    while (sig.length < 4) {
      const { done, value } = await reader.read();
      if (done) break;
      head.push(value);
      sig.push(...value.subarray(0, 4 - sig.length));
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
  if (sig.length < 4 || !SIGNATURES[format].includes(String.fromCharCode(...sig))) {
    await reader.cancel().catch(() => undefined);
    return null;
  }
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const h of head) c.enqueue(h);
    },
    async pull(c) {
      const { done, value } = await reader.read();
      if (done) c.close();
      else c.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** Set or clear the business body font, with an optimistic version. A new key must name an uploaded font file. */
export async function saveFontCommand(
  tx: TxHandle,
  ctx: CommandContext,
  body: z.infer<typeof SaveFontSchema>,
  store: ObjectStore,
): Promise<CommandResult> {
  const tenantId = ctx.tenant.tenantId;
  // Checked before the row lock, so the object-store read never holds it.
  if (body.key !== null) {
    const format = fontKeyFormat(tenantId, body.key);
    if (format === null)
      throw new DomainError("VALIDATION_FAILED", "That font was not uploaded here.");
    const obj = await store.get(body.key);
    if (obj === null)
      throw new DomainError("VALIDATION_FAILED", "Upload the font before saving it.");
    // A signature check only, against a renamed file or image: renderers sanitise the font tables themselves.
    const font = await fontStream(obj, format);
    if (font === null)
      throw new DomainError("VALIDATION_FAILED", "The font must be a WOFF2, TTF or OTF file.");
    await font.cancel();
  }
  const cur = await tx.query<FontRow>(
    `select ${FCOLUMNS} from theming.fonts where tenant_id = $1 for update`,
    [tenantId],
  );
  const existing = cur.rows[0];
  if (existing !== undefined && body.version !== existing.version)
    throw new DomainError("CONFLICT", "Someone else changed the font. Reload and try again.");
  const key = body.key;
  const name = key === null ? null : body.name;
  // Each save of a font re-confirms the licence: the row records who said so last, and when.
  const by = key === null ? null : ctx.userId;
  const at = key === null ? null : ctx.now;
  const r =
    existing === undefined
      ? await tx.query<FontRow>(
          `insert into theming.fonts
             (id, tenant_id, body_key, name, licence_confirmed_by, licence_confirmed_at, updated_by, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8) returning ${FCOLUMNS}`,
          [ctx.ids.uuidv7(), tenantId, key, name, by, at, ctx.userId, ctx.now],
        )
      : await tx.query<FontRow>(
          `update theming.fonts
              set version = version + 1, body_key = $3, name = $4, licence_confirmed_by = $5,
                  licence_confirmed_at = $6, updated_by = $7, updated_at = $8
            where tenant_id = $1 and id = $2 returning ${FCOLUMNS}`,
          [tenantId, existing.id, key, name, by, at, ctx.userId, ctx.now],
        );
  const after = toFont(one(r.rows));
  return {
    status: 200,
    body: after,
    audit: [
      {
        action: "theming.font.saved",
        entity: "theming.font",
        entityId: after.id,
        ...(existing === undefined ? {} : { before: toFont(existing) }),
        after: { ...after, licenceConfirmedBy: by },
      },
    ],
    events: [
      themingEvent(FontChangedV1, ctx, `font/${after.id}`, {
        fontId: after.id,
        version: after.version,
        key: after.key,
      }),
    ],
  };
}
