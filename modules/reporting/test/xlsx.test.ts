import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { MAX_EXPORT_ROWS } from "../src/export-job.ts";
import { XLSX_MAX_ROWS, createXlsxWriter } from "../src/xlsx.ts";

import { unzip } from "./unzip.ts";

describe("xlsx writer", () => {
  it("writes a valid one-sheet workbook with typed cells", async () => {
    const w = createXlsxWriter("Sale lines");
    w.row(["sku", "qty", "total"]);
    w.row(["A-1", 1.5, 1250]);
    const parts = unzip(await w.end());
    expect([...parts.keys()].sort()).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/workbook.xml",
      "xl/worksheets/sheet1.xml",
    ]);
    expect(parts.get("xl/workbook.xml")).toContain('<sheet name="Sale lines"');
    const sheet = parts.get("xl/worksheets/sheet1.xml") ?? "";
    expect(sheet).toContain(
      '<row r="2"><c t="inlineStr"><is><t xml:space="preserve">A-1</t></is></c><c><v>1.5</v></c><c><v>1250</v></c></row>',
    );
  });

  it("keeps formula-looking text as text and escapes or drops what XML cannot hold", async () => {
    const w = createXlsxWriter("x");
    w.row(['=HYPERLINK("http://x")', "a & <b>\u0001", Number.NaN]);
    const sheet = unzip(await w.end()).get("xl/worksheets/sheet1.xml") ?? "";
    expect(sheet).not.toContain("<f>");
    expect(sheet).toContain("=HYPERLINK(&quot;http://x&quot;)");
    expect(sheet).toContain(">a &amp; &lt;b&gt;</t>");
    expect(sheet).toContain(">NaN</t>");
  });

  it("cuts a cell at Excel's 32,767 characters", async () => {
    const w = createXlsxWriter("x");
    w.row(["y".repeat(40_000)]);
    const sheet = unzip(await w.end()).get("xl/worksheets/sheet1.xml") ?? "";
    expect(sheet).toContain(`>${"y".repeat(32_767)}</t>`);
    expect(sheet).not.toContain("y".repeat(32_768));
  });

  it("fits the largest export, plus its header row, in one sheet", () => {
    expect(MAX_EXPORT_ROWS + 1).toBeLessThanOrEqual(XLSX_MAX_ROWS);
  });

  it("waits for zlib when it falls behind, and still writes every row", async () => {
    const w = createXlsxWriter("x");
    // Random text barely compresses, so zlib's input buffer fills and drain has to wait.
    const big = () => randomBytes(48 * 1024).toString("base64");
    for (let i = 0; i < 40; i++) w.row([big()]);
    await w.drain();
    w.row(["last"]);
    const sheet = unzip(await w.end()).get("xl/worksheets/sheet1.xml") ?? "";
    expect(sheet).toContain('<row r="41">');
  });

  it("gives the same bytes for the same rows", async () => {
    const make = async () => {
      const w = createXlsxWriter("s");
      w.row(["a", 1]);
      return Buffer.concat(await w.end()).toString("hex");
    };
    expect(await make()).toBe(await make());
  });
});
