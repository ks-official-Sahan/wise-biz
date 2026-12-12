/** Same cap as the upload (theming `MAX_FONT_BYTES`): a bigger reply is not a font this tenant uploaded. */
export const MAX_FONT_BYTES = 2 * 1024 * 1024;

export type FontFormat = "ttf" | "otf" | "woff2";

/** What the synced `theme/font/tenant` row carries: the storage key stays on the server. */
export interface FontRef {
  readonly fontId: string;
  readonly version: number;
}

/** Where a platform keeps and registers the font. Native caches a file; web and desktop register the bytes. */
export interface BodyFontPort {
  /** Formats this platform can render: iOS and Android cannot load WOFF2. */
  readonly formats: readonly FontFormat[];
  /** A copy saved by an earlier run, if any. */
  cached(name: string): Promise<string | undefined>;
  /** Keeps the bytes (dropping older fonts) and returns what `register` takes. */
  store(name: string, format: FontFormat, bytes: Uint8Array): Promise<string | Uint8Array>;
  register(family: string, source: string | Uint8Array): Promise<void>;
}

export interface BodyFontDeps {
  readonly port: BodyFontPort;
  /** The signed GET of the font file. */
  readonly download: () => Promise<Uint8Array>;
  /** The family to use as the body font, or undefined for the curated one. */
  readonly onChange: (family: string | undefined) => void;
  readonly onError: (error: unknown) => void;
}

const SAFE_ID = /^[0-9A-Za-z-]{1,64}$/;

/** Reads the synced row; anything that could not name a cache file safely counts as no font. */
export function parseFontRef(payload: string | undefined): FontRef | undefined {
  if (payload === undefined) return undefined;
  try {
    const row = JSON.parse(payload) as { fontId?: unknown; version?: unknown };
    const { fontId, version } = row;
    if (typeof fontId !== "string" || !SAFE_ID.test(fontId)) return undefined;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return undefined;
    return { fontId, version };
  } catch {
    return undefined;
  }
}

/** The format from the file's first four bytes (sfnt version or WOFF2 signature). */
export function sniffFont(bytes: Uint8Array): FontFormat | undefined {
  if (bytes.length < 4) return undefined;
  const tag = String.fromCharCode(...bytes.subarray(0, 4));
  if (tag === "\u0000\u0001\u0000\u0000" || tag === "true") return "ttf";
  if (tag === "OTTO") return "otf";
  if (tag === "wOF2") return "woff2";
  return undefined;
}

/** The file arrived but this till can never use it: retrying the same version would only download it again. */
class FontRefused extends Error {}

async function load(ref: FontRef, deps: BodyFontDeps, family: string): Promise<void> {
  const { port } = deps;
  const base = `${ref.fontId}-${String(ref.version)}`;
  let source: string | Uint8Array | undefined;
  for (const format of port.formats) {
    source = await port.cached(`${base}.${format}`);
    if (source !== undefined) break;
  }
  if (source === undefined) {
    const bytes = await deps.download();
    if (bytes.byteLength > MAX_FONT_BYTES)
      throw new FontRefused("font file is over the size limit");
    const format = sniffFont(bytes);
    if (format === undefined || !port.formats.includes(format))
      throw new FontRefused(`this till cannot render a ${format ?? "unknown"} font`);
    source = await port.store(`${base}.${format}`, format, bytes);
  }
  await port.register(family, source);
}

/**
 * Applies the synced font row in the background: never awaited by startup or checkout, and any failure leaves the
 * curated font in place. The family name carries the version, because a loaded family cannot be replaced in place.
 */
export function bodyFontLoader(deps: BodyFontDeps): (payload: string | undefined) => void {
  let wanted: string | undefined;
  return (payload) => {
    const ref = parseFontRef(payload);
    const family = ref === undefined ? undefined : `wb-${ref.fontId}-${String(ref.version)}`;
    if (family === wanted) return;
    wanted = family;
    if (ref === undefined || family === undefined) {
      deps.onChange(undefined);
      return;
    }
    load(ref, deps, family).then(
      () => {
        if (wanted === family) deps.onChange(family);
      },
      (error: unknown) => {
        // A failed download is forgotten so the next theme pull retries it; a refused file waits for a new version.
        if (wanted === family && !(error instanceof FontRefused)) wanted = undefined;
        deps.onError(error);
      },
    );
  };
}
