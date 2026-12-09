// Dependency-free PDF 1.4 writer for sales quotes. Pure: no IO, no Date.
import { format, money } from "@wise-biz/money";

export interface QuotePdfInput {
  readonly businessName: string;
  readonly branchName: string;
  readonly quoteNo: number; // printed as "Q-<n>"
  readonly issuedOn: string; // YYYY-MM-DD
  readonly validUntil: string; // YYYY-MM-DD
  readonly currency: string; // ISO 4217
  readonly lines: readonly {
    name: string;
    qty: string;
    unitPriceMinor: number;
    totalMinor: number;
  }[];
  readonly discountMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
  readonly notes: string;
}

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 40;
const RIGHT = 555;
const BOTTOM = 60; // cursor floor; below this a new page starts
const FOOTER_Y = 30;
const ROW_H = 16;
const NOTE_WRAP = 90;
const COL = {
  itemX: MARGIN,
  itemMaxW: 280,
  qtyRight: 370,
  unitRight: 460,
  totalRight: RIGHT,
} as const;

// shortcut: Latin-1 only (standard fonts), embed a TTF when non-Latin scripts are needed.
function sanitize(s: string): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    out += c > 0xff || c < 0x20 || (c >= 0x7f && c <= 0x9f) ? "?" : ch;
  }
  return out;
}

const escapePdf = (s: string): string => s.replace(/[\\()]/g, "\\$&");
const textWidth = (s: string, size: number): number => s.length * 0.5 * size;
const num = (n: number): string => n.toFixed(2);

function fit(s: string, size: number, maxW: number): string {
  const t = sanitize(s);
  if (textWidth(t, size) <= maxW) return t;
  const maxChars = Math.max(0, Math.floor(maxW / (0.5 * size)) - 3);
  return `${t.slice(0, maxChars)}...`;
}

function textOp(
  x: number,
  y: number,
  size: number,
  bold: boolean,
  s: string,
  right = false,
): string {
  const t = sanitize(s);
  const left = right ? x - textWidth(t, size) : x;
  return `BT /${bold ? "F2" : "F1"} ${String(size)} Tf ${num(left)} ${num(y)} Td (${escapePdf(t)}) Tj ET`;
}

function wrap(paragraphs: readonly string[], cols: number): string[] {
  const out: string[] = [];
  for (const para of paragraphs) {
    let line = "";
    for (const word of para.split(/ +/)) {
      let w = word;
      while (w.length > cols) {
        if (line) {
          out.push(line);
          line = "";
        }
        out.push(w.slice(0, cols));
        w = w.slice(cols);
      }
      if (line === "") line = w;
      else if (line.length + 1 + w.length <= cols) line += ` ${w}`;
      else {
        out.push(line);
        line = w;
      }
    }
    out.push(line);
  }
  return out;
}

/** Money as printed on the quote: one formatter for the whole platform (`@wise-biz/money`), ISO code display. */
export const formatMoney = (minor: number, currency: string): string =>
  format(money(minor, currency), "en", { display: "code" });

export function renderQuotePdf(q: QuotePdfInput): Uint8Array<ArrayBuffer> {
  const pages: string[][] = [];
  let ops: string[] = [];
  let y = PAGE_H - MARGIN;

  const newPage = (): void => {
    ops = [];
    pages.push(ops);
    y = PAGE_H - MARGIN;
  };
  const row = (name: string, qty: string, unit: string, total: string, bold: boolean): void => {
    ops.push(textOp(COL.itemX, y, 10, bold, fit(name, 10, COL.itemMaxW), false));
    ops.push(textOp(COL.qtyRight, y, 10, bold, qty, true));
    ops.push(textOp(COL.unitRight, y, 10, bold, unit, true));
    ops.push(textOp(COL.totalRight, y, 10, bold, total, true));
    y -= ROW_H;
  };
  const tableHeader = (): void => {
    row("Item", "Qty", "Unit", "Total", true);
    ops.push(
      `${String(MARGIN)} ${num(y + ROW_H - 4)} m ${String(RIGHT)} ${num(y + ROW_H - 4)} l S`,
    );
    y -= 4;
  };
  const need = (h: number): void => {
    if (y - h < BOTTOM) {
      newPage();
      tableHeader();
    }
  };
  const money = (minor: number): string => formatMoney(minor, q.currency);

  newPage();
  ops.push(textOp(MARGIN, y, 16, true, q.businessName));
  y -= 20;
  ops.push(textOp(MARGIN, y, 10, false, q.branchName));
  y -= 24;
  ops.push(textOp(MARGIN, y, 14, true, `Quotation Q-${String(q.quoteNo)}`));
  y -= 20;
  ops.push(textOp(MARGIN, y, 10, false, `Issued: ${q.issuedOn}`));
  y -= 14;
  ops.push(textOp(MARGIN, y, 10, false, `Valid until: ${q.validUntil}`));
  y -= 24;
  tableHeader();
  for (const l of q.lines) {
    need(ROW_H);
    row(l.name, l.qty, money(l.unitPriceMinor), money(l.totalMinor), false);
  }

  y -= 8;
  const summary = (label: string, value: string, bold: boolean): void => {
    need(ROW_H);
    ops.push(textOp(COL.unitRight, y, 10, bold, label, true));
    ops.push(textOp(COL.totalRight, y, 10, bold, value, true));
    y -= ROW_H;
  };
  if (q.discountMinor > 0) summary("Discount", money(-q.discountMinor), false);
  summary("Tax", money(q.taxMinor), false);
  summary("Total", money(q.totalMinor), true);

  if (q.notes.trim() !== "") {
    y -= 12;
    need(ROW_H);
    ops.push(textOp(MARGIN, y, 10, true, "Notes"));
    y -= 14;
    for (const line of wrap(q.notes.split(/\r?\n/).map(sanitize), NOTE_WRAP)) {
      need(14);
      ops.push(textOp(MARGIN, y, 10, false, line));
      y -= 14;
    }
  }

  pages.forEach((page, i) => {
    const label = `Page ${String(i + 1)} of ${String(pages.length)}`;
    page.push(textOp(PAGE_W / 2 - textWidth(label, 9) / 2, FOOTER_Y, 9, false, label));
  });
  return assemble(pages.map((p) => p.join("\n")));
}

// Object ids: 1 catalog, 2 pages, 3 Helvetica, 4 Helvetica-Bold, page k = 5+2k, its content = 6+2k.
function assemble(contents: readonly string[]): Uint8Array<ArrayBuffer> {
  const n = contents.length;
  const objs: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${contents.map((_, k) => `${String(5 + 2 * k)} 0 R`).join(" ")}] /Count ${String(n)} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];
  contents.forEach((c, k) => {
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(PAGE_W)} ${String(PAGE_H)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${String(6 + 2 * k)} 0 R >>`,
    );
    objs.push(`<< /Length ${String(c.length)} >>\nstream\n${c}\nendstream`);
  });

  const header = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1");
  const bodies = objs.map((body, i) =>
    Buffer.from(`${String(i + 1)} 0 obj\n${body}\nendobj\n`, "latin1"),
  );
  const offsets: number[] = [];
  let at = header.length;
  for (const b of bodies) {
    offsets.push(at);
    at += b.length;
  }
  const xrefAt = at;
  const xref =
    `xref\n0 ${String(objs.length + 1)}\n0000000000 65535 f\r\n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n\r\n`).join("");
  const trailer = `trailer\n<< /Size ${String(objs.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xrefAt)}\n%%EOF\n`;
  return Buffer.concat([header, ...bodies, Buffer.from(xref + trailer, "latin1")]);
}
