// XLSX writer on node:zlib, no dependency: one sheet, inline strings, numbers as numbers. Pure apart from zlib.
import { once } from "node:events";
import { crc32, createDeflateRaw, deflateRawSync } from "node:zlib";

export type XlsxCell = string | number;

/** Excel's own limits: rows per sheet and characters per cell. */
export const XLSX_MAX_ROWS = 1_048_576;
const MAX_CELL_CHARS = 32_767;
// shortcut: no ZIP64, so the sheet's XML must stay under 4 GiB; 1M rows of 12 short columns is ~0.5 GiB.
const MAX_ZIP_SIZE = 0xffff_ffff;

const STATIC_PARTS: readonly (readonly [string, string])[] = [
  [
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
  ],
  [
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  ],
  [
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
  ],
  [
    "xl/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  ],
];

const workbookXml = (sheet: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escape(sheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;

const SHEET_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`;
const SHEET_TAIL = `</sheetData></worksheet>`;

// XML 1.0 forbids most C0 controls; a lone surrogate is not valid UTF-8 either.
const INVALID_XML =
  // eslint-disable-next-line no-control-regex -- matching the characters XML cannot hold is the point
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function escape(s: string): string {
  return s
    .replace(INVALID_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * One cell. Text is always an inline string, never a formula, so "=cmd|..." stays text when opened (no CSV-style
 * injection); numbers are numeric cells. Non-finite numbers would be invalid XML values, so they are written as text.
 */
function cellXml(v: XlsxCell): string {
  if (typeof v === "number" && Number.isFinite(v)) return `<c><v>${String(v)}</v></c>`;
  const s = String(v).slice(0, MAX_CELL_CHARS);
  return `<c t="inlineStr"><is><t xml:space="preserve">${escape(s)}</t></is></c>`;
}

interface Entry {
  readonly name: Buffer;
  /** Deflated bytes, kept as zlib's chunks so the sheet is copied once, into the final file. */
  readonly data: readonly Buffer[];
  readonly crc: number;
  readonly size: number;
}

export interface XlsxWriter {
  /** Appends one row. Text goes to zlib at once; only compressed bytes stay in memory. */
  row(cells: readonly XlsxCell[]): void;
  /** Resolves once zlib has caught up; a caller writing many rows awaits it between batches to bound memory. */
  drain(): Promise<void>;
  /** Closes the sheet and returns the .xlsx file as its parts, in order (ObjectStore.put sends them unjoined). */
  end(): Promise<Buffer[]>;
}

/** A one-sheet workbook. The sheet XML is deflated as it is written; only the compressed bytes are kept. */
export function createXlsxWriter(sheetName: string): XlsxWriter {
  const deflate = createDeflateRaw();
  const chunks: Buffer[] = [];
  deflate.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve, reject) => {
    deflate.on("end", resolve);
    deflate.on("error", reject);
  });
  let crc = 0;
  let size = 0;
  let rows = 0;
  const write = (s: string) => {
    const b = Buffer.from(s, "utf8");
    crc = crc32(b, crc);
    size += b.length;
    if (size > MAX_ZIP_SIZE) throw new RangeError("sheet too large for a zip without ZIP64");
    deflate.write(b);
  };
  write(SHEET_HEAD);
  return {
    row(cells) {
      rows += 1;
      if (rows > XLSX_MAX_ROWS) throw new RangeError("more rows than one Excel sheet holds");
      write(`<row r="${String(rows)}">${cells.map(cellXml).join("")}</row>`);
    },
    async drain() {
      if (deflate.writableNeedDrain) await once(deflate, "drain");
    },
    async end() {
      write(SHEET_TAIL);
      deflate.end();
      await done;
      const sheet: Entry = {
        name: Buffer.from("xl/worksheets/sheet1.xml"),
        data: chunks,
        crc,
        size,
      };
      const statics = [
        ...STATIC_PARTS,
        ["xl/workbook.xml", workbookXml(sheetName.slice(0, 31))] as const,
      ].map(([name, xml]): Entry => {
        const raw = Buffer.from(xml, "utf8");
        return {
          name: Buffer.from(name),
          data: [deflateRawSync(raw)],
          crc: crc32(raw),
          size: raw.length,
        };
      });
      return zip([...statics, sheet]);
    },
  };
}

/** In-memory zip: every entry is already deflated, so sizes and CRCs go in the local headers. */
function zip(entries: readonly Entry[]): Buffer[] {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const csize = e.data.reduce((n, c) => n + c.length, 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0 (deflate)
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(0x00210000, 10); // 1980-01-01 00:00, fixed so the same rows give the same bytes
    local.writeUInt32LE(e.crc >>> 0, 14);
    local.writeUInt32LE(csize, 18);
    local.writeUInt32LE(e.size, 22);
    local.writeUInt16LE(e.name.length, 26);
    local.writeUInt16LE(0, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(0x00210000, 12);
    cd.writeUInt32LE(e.crc >>> 0, 16);
    cd.writeUInt32LE(csize, 20);
    cd.writeUInt32LE(e.size, 24);
    cd.writeUInt16LE(e.name.length, 28);
    cd.writeUInt32LE(offset, 42);
    parts.push(local, e.name, ...e.data);
    central.push(cd, e.name);
    offset += 30 + e.name.length + csize;
    if (offset > MAX_ZIP_SIZE) throw new RangeError("file too large for a zip without ZIP64");
  }
  const cdBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  parts.push(cdBytes, end);
  return parts;
}
