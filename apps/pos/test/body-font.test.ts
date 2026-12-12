import { describe, expect, it, vi } from "vitest";

import { bodyFontLoader, parseFontRef, sniffFont } from "../src/ui/body-font.ts";

import type { BodyFontPort, FontFormat } from "../src/ui/body-font.ts";

const TTF = new Uint8Array([0, 1, 0, 0, 9, 9]);
const OTF = new Uint8Array([0x4f, 0x54, 0x54, 0x4f, 9]);
const WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 9]);
const FONT_ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const row = (version: number, fontId = FONT_ID) => JSON.stringify({ fontId, version });

/** A port that keeps "files" in a map, like the native cache, and records what it registered. */
function memoryPort(formats: readonly FontFormat[] = ["ttf", "otf"]) {
  const files = new Map<string, Uint8Array>();
  const registered: { family: string; source: string | Uint8Array }[] = [];
  const port: BodyFontPort = {
    formats,
    cached: (name) => Promise.resolve(files.has(name) ? `file:///${name}` : undefined),
    store: (name, _format, bytes) => {
      files.clear();
      files.set(name, bytes);
      return Promise.resolve(`file:///${name}`);
    },
    register: (family, source) => {
      registered.push({ family, source });
      return Promise.resolve();
    },
  };
  return { port, files, registered };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("sniffFont", () => {
  it("names the format from the file signature, not from any name", () => {
    expect(sniffFont(TTF)).toBe("ttf");
    expect(sniffFont(new Uint8Array([0x74, 0x72, 0x75, 0x65]))).toBe("ttf");
    expect(sniffFont(OTF)).toBe("otf");
    expect(sniffFont(WOFF2)).toBe("woff2");
    expect(sniffFont(new Uint8Array([0x3c, 0x68, 0x74, 0x6d]))).toBeUndefined();
    expect(sniffFont(new Uint8Array([0, 1]))).toBeUndefined();
  });
});

describe("parseFontRef", () => {
  it("reads a synced font row and rejects anything that cannot name a cache file safely", () => {
    expect(parseFontRef(row(2))).toEqual({ fontId: FONT_ID, version: 2 });
    expect(parseFontRef(undefined)).toBeUndefined();
    expect(parseFontRef("{bad")).toBeUndefined();
    expect(parseFontRef(row(0))).toBeUndefined();
    expect(parseFontRef(row(1, "../../etc/passwd"))).toBeUndefined();
  });
});

describe("bodyFontLoader", () => {
  it("downloads once, caches the file, and names the family by font and version", async () => {
    const { port, files, registered } = memoryPort();
    const download = vi.fn(() => Promise.resolve(TTF));
    const onChange = vi.fn();
    const apply = bodyFontLoader({ port, download, onChange, onError: vi.fn() });
    apply(row(2));
    apply(row(2)); // a second theme pull while the first load runs does not fetch again
    await settle();
    expect(download).toHaveBeenCalledTimes(1);
    expect([...files.keys()]).toEqual([`${FONT_ID}-2.ttf`]);
    expect(registered).toEqual([{ family: `wb-${FONT_ID}-2`, source: `file:///${FONT_ID}-2.ttf` }]);
    expect(onChange).toHaveBeenLastCalledWith(`wb-${FONT_ID}-2`);

    // A restart finds the cached file and never touches the network.
    const again = vi.fn(() => Promise.reject(new Error("offline")));
    const restarted = bodyFontLoader({ port, download: again, onChange, onError: vi.fn() });
    restarted(row(2));
    await settle();
    expect(again).not.toHaveBeenCalled();
    expect(registered).toHaveLength(2);
  });

  it("falls back to the curated font when the upload is removed", async () => {
    const { port } = memoryPort();
    const onChange = vi.fn();
    const apply = bodyFontLoader({
      port,
      download: () => Promise.resolve(OTF),
      onChange,
      onError: vi.fn(),
    });
    apply(row(3));
    await settle();
    expect(onChange).toHaveBeenLastCalledWith(`wb-${FONT_ID}-3`);
    apply(undefined);
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it("keeps the system font and reports when the file is too big or not a font the till can use", async () => {
    for (const bytes of [new Uint8Array(2 * 1024 * 1024 + 1), WOFF2]) {
      const { port, registered } = memoryPort();
      const onChange = vi.fn();
      const onError = vi.fn();
      const download = vi.fn(() => Promise.resolve(bytes));
      const apply = bodyFontLoader({ port, download, onChange, onError });
      apply(row(1));
      await settle();
      expect(registered).toEqual([]);
      expect(onChange).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      // The same file would be refused again: later theme pulls must not download it on every poll.
      apply(row(1));
      await settle();
      expect(download).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
    }
  });

  it("retries after a failed download, and ignores a load that a newer version replaced", async () => {
    const { port } = memoryPort();
    const onChange = vi.fn();
    const onError = vi.fn();
    let fail = true;
    const apply = bodyFontLoader({
      port,
      download: () => (fail ? Promise.reject(new Error("offline")) : Promise.resolve(TTF)),
      onChange,
      onError,
    });
    apply(row(1));
    await settle();
    expect(onError).toHaveBeenCalledTimes(1);
    fail = false;
    apply(row(1));
    apply(row(2)); // replaces version 1 before it finished
    await settle();
    expect(onChange.mock.calls).toEqual([[`wb-${FONT_ID}-2`]]);
  });
});
