import { describe, expect, it } from "vitest";

import { fontProblem } from "./font.ts";

const file = (bytes: number[], size?: number) => {
  const f = new File([new Uint8Array(bytes)], "brand.woff2");
  return size === undefined ? f : Object.defineProperty(f, "size", { value: size });
};

describe("fontProblem", () => {
  it("accepts a file that starts with the WOFF2 signature", async () => {
    expect(await fontProblem(file([0x77, 0x4f, 0x46, 0x32, 0, 1]))).toBeNull();
  });

  it("names the fix for a TTF, an empty file and a file over 2 MB", async () => {
    expect(await fontProblem(file([0, 1, 0, 0, 0]))).toMatch(/WOFF2/);
    expect(await fontProblem(file([]))).toMatch(/WOFF2/);
    expect(await fontProblem(file([0x77, 0x4f, 0x46, 0x32], 3 * 1024 * 1024))).toMatch(/2 MB/);
  });
});
