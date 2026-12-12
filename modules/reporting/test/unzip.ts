import { crc32, inflateRawSync } from "node:zlib";

import { expect } from "vitest";

/** Reads a zip through its central directory, checking every entry's CRC: an independent reader for the writer. */
export function unzip(file: Uint8Array | readonly Uint8Array[]): Map<string, string> {
  const b = Array.isArray(file) ? Buffer.concat(file) : Buffer.from(file as Uint8Array);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    expect(b.readUInt32LE(p)).toBe(0x02014b50);
    const crc = b.readUInt32LE(p + 16);
    const csize = b.readUInt32LE(p + 20);
    const nameLen = b.readUInt16LE(p + 28);
    const extra = b.readUInt16LE(p + 30);
    const comment = b.readUInt16LE(p + 32);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = inflateRawSync(b.subarray(start, start + csize));
    expect(crc32(raw)).toBe(crc);
    out.set(name, raw.toString("utf8"));
    p += 46 + nameLen + extra + comment;
  }
  return out;
}
