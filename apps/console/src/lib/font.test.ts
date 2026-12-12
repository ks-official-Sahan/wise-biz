import { describe, expect, it } from "vitest";

import { fontFormat, fontProblem } from "./font.ts";

const file = (bytes: number[], size?: number) => {
  const f = new File([new Uint8Array(bytes)], "brand.woff2");
  return size === undefined ? f : Object.defineProperty(f, "size", { value: size });
};

describe("fontProblem", () => {
  it("accepts a file that starts with the WOFF2 signature", async () => {
    expect(await fontProblem(file([0x77, 0x4f, 0x46, 0x32, 0, 1]))).toBeNull();
  });

  it("accepts TTF and OTF too, for the iOS and Android tills", async () => {
    expect(await fontFormat(file([0, 1, 0, 0, 0]))).toBe("ttf");
    expect(await fontFormat(file([0x74, 0x72, 0x75, 0x65]))).toBe("ttf");
    expect(await fontFormat(file([0x4f, 0x54, 0x54, 0x4f, 0]))).toBe("otf");
    expect(await fontFormat(file([0x77, 0x4f, 0x46, 0x32]))).toBe("woff2");
    expect(await fontProblem(file([0x4f, 0x54, 0x54, 0x4f, 0]))).toBeNull();
  });

  it("names the fix for an image, an empty file and a file over 2 MB", async () => {
    expect(await fontProblem(file([0x89, 0x50, 0x4e, 0x47]))).toMatch(/WOFF2, TTF or OTF/);
    expect(await fontProblem(file([]))).toMatch(/WOFF2, TTF or OTF/);
    expect(await fontProblem(file([0x77, 0x4f, 0x46, 0x32], 3 * 1024 * 1024))).toMatch(/2 MB/);
  });
});
