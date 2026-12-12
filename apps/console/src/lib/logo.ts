import { useQuery } from "@tanstack/react-query";
import { ditherToMono, rasterLogo } from "@wise-biz/receipt";

import { api } from "./api.ts";

export type LogoVariant = "light" | "dark";
export interface ReceiptLogo {
  readonly width: number;
  readonly height: number;
  /** Packed 1-bit rows, MSB first (ESC/POS raster order), base64. */
  readonly bits: string;
}
export interface Logo {
  readonly id: string;
  readonly version: number;
  readonly light: string | null;
  readonly dark: string | null;
  readonly receipt: ReceiptLogo | null;
  readonly updatedAt: string;
}

export const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
/** 384 dots is the print width of a 58 mm printer, so the logo fits both paper sizes. */
export const RECEIPT_DOTS = 384;
export const RECEIPT_ROWS = 160;

export const logoKeys = { logo: (t: string) => [t, "branding", "logo"] as const };

export const useLogo = (t: string) =>
  useQuery({
    queryKey: logoKeys.logo(t),
    queryFn: ({ signal }) => api<{ logo: Logo | null }>("GET", "/v1/theming/logo", { signal }),
    staleTime: 0,
    select: (d) => d.logo,
  });

/** Same-origin image route: the session cookie rides along and img-src 'self' allows it. The version busts the cache. */
export const logoSrc = (variant: LogoVariant, version: number): string =>
  `/v1/theming/logo/${variant}?v=${String(version)}`;

/** Why a picked file cannot be a logo, or null when it can. */
export function fileProblem(file: { type: string; size: number }): string | null {
  if (!(LOGO_TYPES as readonly string[]).includes(file.type))
    return "Use a PNG, JPEG or WebP image.";
  if (file.size > MAX_LOGO_BYTES) return "Use an image under 2 MB.";
  return null;
}

/** The receipt size for an image: at most RECEIPT_DOTS wide (a whole byte) and RECEIPT_ROWS tall, aspect kept. */
export function receiptSize(w: number, h: number): { width: number; height: number } {
  const scale = Math.min(1, RECEIPT_DOTS / w, RECEIPT_ROWS / h);
  const width = Math.max(8, Math.floor((w * scale) / 8) * 8);
  // The byte floor can stretch a sliver-thin image, so the row cap is applied again.
  return { width, height: Math.min(RECEIPT_ROWS, Math.max(1, Math.round((h * width) / w))) };
}

/** RGBA pixels (transparent counts as paper) to the packed, dithered raster the till prints. */
export function packReceipt(rgba: Uint8ClampedArray, width: number, height: number): ReceiptLogo {
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    const a = (rgba[i * 4 + 3] ?? 0) / 255;
    const lum =
      0.299 * (rgba[i * 4] ?? 0) + 0.587 * (rgba[i * 4 + 1] ?? 0) + 0.114 * (rgba[i * 4 + 2] ?? 0);
    gray[i] = Math.round(lum * a + 255 * (1 - a));
  }
  // rasterLogo prefixes the 8-byte GS v 0 header; the till adds its own, so only the rows travel.
  const rows = rasterLogo(ditherToMono(gray, width, height), width, height).subarray(8);
  let bin = "";
  for (const b of rows) bin += String.fromCharCode(b);
  return { width, height, bits: btoa(bin) };
}

/** Draws the image at receipt size and packs it. Browser only (canvas). */
export async function receiptFromFile(file: Blob): Promise<ReceiptLogo> {
  const img = await createImageBitmap(file);
  const { width, height } = receiptSize(img.width, img.height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("This browser cannot read images.");
  ctx.drawImage(img, 0, 0, width, height);
  img.close();
  return packReceipt(ctx.getImageData(0, 0, width, height).data, width, height);
}

/** A data URL that shows the packed raster as the printer will: black dots on white. */
export function receiptPreview(r: ReceiptLogo): string {
  const canvas = document.createElement("canvas");
  canvas.width = r.width;
  canvas.height = r.height;
  const ctx = canvas.getContext("2d");
  if (ctx === null) return "";
  const out = ctx.createImageData(r.width, r.height);
  const bytes = Uint8Array.from(atob(r.bits), (ch) => ch.charCodeAt(0));
  const perRow = r.width / 8;
  for (let y = 0; y < r.height; y++)
    for (let x = 0; x < r.width; x++) {
      const on = ((bytes[y * perRow + (x >> 3)] ?? 0) & (0x80 >> (x & 7))) !== 0;
      out.data.fill(on ? 0 : 255, (y * r.width + x) * 4, (y * r.width + x) * 4 + 3);
      out.data[(y * r.width + x) * 4 + 3] = 255;
    }
  ctx.putImageData(out, 0, 0);
  return canvas.toDataURL();
}

/** Presign, then PUT the bytes straight to object storage. Returns the key to save. */
export async function uploadLogo(file: File, variant: LogoVariant): Promise<string> {
  const up = await api<{ key: string; url: string; headers: Record<string, string> }>(
    "POST",
    "/v1/theming/logo/uploads",
    { body: { variant, contentType: file.type, bytes: file.size } },
  );
  // The browser sets content-length from the body itself; it matches file.size, which was signed.
  const put = await fetch(up.url, { method: "PUT", headers: up.headers, body: file });
  if (!put.ok) throw new Error("The upload failed. Check your connection and try again.");
  return up.key;
}
