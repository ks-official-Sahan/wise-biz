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

/** Thrown when a newer font row took over mid-load: the result is dropped, and nothing is reported. */
class FontSuperseded extends Error {}

async function load(
  ref: FontRef,
  deps: BodyFontDeps,
  family: string,
  isWanted: () => boolean,
): Promise<void> {
  const { port } = deps;
  const base = `${ref.fontId}-${String(ref.version)}`;
  const current = () => {
    if (!isWanted()) throw new FontSuperseded();
  };
  for (const format of port.formats) {
    const cached = await port.cached(`${base}.${format}`);
    if (cached === undefined) continue;
    current();
    try {
      await port.register(family, cached);
      return;
    } catch {
      break; // A damaged cache file: download it again below, which overwrites it.
    }
  }
  current();
  const bytes = await deps.download();
  if (bytes.byteLength > MAX_FONT_BYTES) throw new FontRefused("font file is over the size limit");
  const format = sniffFont(bytes);
  if (format === undefined || !port.formats.includes(format))
    throw new FontRefused(`this till cannot render a ${format ?? "unknown"} font`);
  // Checked before store, because the native store deletes every other cached file, the newer one included.
  current();
  const source = await port.store(`${base}.${format}`, format, bytes);
  current();
  try {
    await port.register(family, source);
  } catch (error) {
    throw new FontRefused("this till cannot load the font file", { cause: error });
  }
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
    load(ref, deps, family, () => wanted === family)
      .then(
        () => {
          // A throw here is the screen's, not the file's: reported below without a retry.
          if (wanted === family) deps.onChange(family);
        },
        (error: unknown) => {
          if (error instanceof FontSuperseded) return;
          // A failed download is forgotten so the next theme pull retries it; a refused file waits for a new version.
          if (wanted === family && !(error instanceof FontRefused)) wanted = undefined;
          throw error;
        },
      )
      .catch((error: unknown) => {
        deps.onError(error);
      })
      .catch(() => undefined); // onError is the last reporter: a throw there has nowhere left to go.
  };
}
