# 0036. Excel exports without a library; no PDF line export

Status: Accepted
Date: 2026-12-13

## Context

The sale-lines export (P1-14) produced only a gzipped CSV. Owners open exports in Excel, where a CSV loses types:
quantities and amounts arrive as text, and long ids turn into numbers in scientific notation. The open items listed
"Excel/PDF exports" as waiting on a library.

The candidates were checked against the export's acceptance line: 1M rows must stream without the worker passing
256 MB.

- `exceljs` 4.4.0: unmaintained since 2023, about 22 MB installed, and its streaming writer still pulls in archiver
  and a tree of dependencies.
- `write-excel-file`, `xlsx` (SheetJS): build the whole workbook in memory, or ship from a non-npm registry.
- `fflate`: a fine zip library, but `node:zlib` already deflates as a stream and exposes `crc32`.

A one-sheet workbook of inline strings and numbers needs four fixed XML parts, the sheet XML and a zip container
with stored sizes. That is about 200 lines.

A PDF of a million sale lines is about 20,000 pages that nobody reads. PDF suits short documents with a layout (the
letterhead report, receipts), and those are blocked on an approved font with Sinhala and Tamil glyphs, not on a
library.

## Decision

- `modules/reporting/src/xlsx.ts` writes XLSX on `node:zlib`, with no dependency: one sheet, inline strings,
  numbers as numbers, no formulas, no styles. Text that looks like a formula stays text. Characters XML cannot hold
  are dropped, cells are cut at 32,767 characters, and the writer refuses more rows than a sheet holds or a file
  past 4 GiB (no ZIP64).
- `POST /v1/reporting/exports` takes `format: "csv" | "xlsx"`, default `csv`. Exports queued before the field
  existed read as CSV.
- Both formats compress as rows arrive and wait for the compressor after every database page. The finished file is
  kept as a list of parts, and `ObjectStore.put` streams the list with its total length, so the file is never joined
  into one buffer. The writer alone, fed 1M rows in a bare Node process, peaks at about 205 MB RSS against the
  256 MB budget. The whole job (`test/export-bench.test.ts`, opt-in with `WB_BENCH=1`: database pages, writer,
  upload) at 1M lines peaked at 166 MB RSS inside vitest and took 171 s on a 4-CPU dev VM. Its synthetic rows compress
  to 12.7 MB; real rows compress to about 67 MB, so a real file adds about 55 MB: about 220 MB, still under 256 MB.
- There is no PDF export of sale lines.

## Consequences

- No new dependency, licence or bundle cost. The writer is ours to keep correct: `test/xlsx.test.ts` checks the zip
  structure, CRCs, escaping and stable output.
- The Excel file is plain: no column widths, bold header or date cells. Dates stay ISO text, which sorts and
  filters correctly.
- The file is still held in memory once, compressed: about 67 MB for 1M rows. A larger cap would need multipart
  upload.
- A PDF line export, if a customer ever asks, gets its own ADR and a library such as `pdfkit` (MIT).
