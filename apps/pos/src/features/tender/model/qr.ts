import qrcode from "qrcode-generator";

/** Light modules around the code: scanners need 4. */
export const QUIET_ZONE = 4;

/**
 * The dark modules of a QR code (error correction M), row by row, as horizontal runs: `[start, length]` in modules. One
 * view per run keeps a typical code to a few hundred views, with no SVG dependency on the till.
 */
export function qrRuns(text: string): {
  readonly size: number;
  readonly rows: readonly (readonly (readonly [number, number])[])[];
} {
  const qr = qrcode(0, "M");
  // The library keeps only the low byte of each UTF-16 unit: hand it UTF-8 bytes as a binary string.
  qr.addData(String.fromCharCode(...new TextEncoder().encode(text)), "Byte");
  qr.make();
  const size = qr.getModuleCount();
  const rows = Array.from({ length: size }, (_, row) => {
    const runs: [number, number][] = [];
    for (let col = 0; col < size; col++) {
      if (!qr.isDark(row, col)) continue;
      const last = runs.at(-1);
      if (last !== undefined && last[0] + last[1] === col) last[1]++;
      else runs.push([col, 1]);
    }
    return runs;
  });
  return { size, rows };
}
