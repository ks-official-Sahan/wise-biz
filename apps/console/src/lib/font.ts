import { useQuery } from "@tanstack/react-query";

import { api } from "./api.ts";

export interface Font {
  readonly id: string;
  readonly version: number;
  readonly key: string | null;
  readonly name: string | null;
  readonly licenceConfirmedAt: string | null;
  readonly updatedAt: string;
}

export const MAX_FONT_BYTES = 2 * 1024 * 1024;
/** The only family name any page gives an uploaded font: the business's own font name never reaches CSS. */
export const CUSTOM_FAMILY = "wb-custom-body";

export const fontKeys = { font: (t: string) => [t, "branding", "font"] as const };

export const useFont = (t: string) =>
  useQuery({
    queryKey: fontKeys.font(t),
    queryFn: ({ signal }) => api<{ font: Font | null }>("GET", "/v1/theming/font", { signal }),
    staleTime: 0,
    select: (d) => d.font,
  });

/** Same-origin font route (font-src 'self'); the version busts the cache. */
export const fontSrc = (version: number): string => `/v1/theming/font/file?v=${String(version)}`;

/** Why a picked file cannot be the font, or null when it can. Reads the first four bytes, like the server. */
export async function fontProblem(file: Blob & { name: string }): Promise<string | null> {
  if (file.size > MAX_FONT_BYTES) return "Use a font file under 2 MB.";
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (String.fromCharCode(...head) !== "wOF2")
    return "Use a WOFF2 font file. Convert TTF or OTF files to WOFF2 first.";
  return null;
}

/** Presign, then PUT the bytes straight to object storage. Returns the key to save. */
export async function uploadFont(file: File): Promise<string> {
  const up = await api<{ key: string; url: string; headers: Record<string, string> }>(
    "POST",
    "/v1/theming/font/uploads",
    { body: { bytes: file.size } },
  );
  const put = await fetch(up.url, { method: "PUT", headers: up.headers, body: file });
  if (!put.ok) throw new Error("The upload failed. Check your connection and try again.");
  return up.key;
}
