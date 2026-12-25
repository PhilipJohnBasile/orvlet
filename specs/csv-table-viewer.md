# CSV and TSV table viewer (row 2075)

Files ending in `.csv` or `.tsv` open in the element-feedback sheet view as one sheet named `Table`,
so a cell comment anchors to a cell exactly like an `.xlsx` cell (`specs/element-feedback.md`).

- **Delimiter.** `.tsv` always uses a tab. For every other file `sniffDelimiter` tries comma, tab,
  semicolon and pipe on the first 20 non-empty records (quote-aware) and takes the candidate that
  splits the most records into the same number (more than one) of fields; a file with none is one
  column.
- **Parser.** RFC-4180 style: quoted fields may hold delimiters, doubled quotes and line breaks;
  CRLF, LF and CR end a record; a leading BOM is dropped.
- **Limits.** 10,000 rows and 200 columns; beyond that the sheet is marked `truncated`.
- **Cells.** Only non-empty values become cells (`A1`, `B1`, ...), so unchanged resolution rules,
  row/column keys and fingerprints apply.

Code: `packages/shared/src/csv-table.ts`, the `xlsx` branch of `element-snapshot.ts`,
`elementDocumentKindForPath`.

## Viewer (`/feedback <file.csv>`)

`CsvGrid` (`packages/ui/src/review/CsvGrid.tsx`) replaces the plain cell grid for `.csv`/`.tsv` files in the
element-feedback pane: only the visible rows and columns are in the DOM (28 px rows, 140 px columns, 6 rows
and 2 columns of overscan), the column-letter header and the file's first row stay fixed while scrolling, and a
cell or rectangle is chosen by dragging, Shift+click or Shift+arrows. **Comment on A3:B5** creates a `cell`
target with `endCell` (top-left in `cell`, bottom-right in `endCell`, `value` = the rectangle's text, rows by
newline and cells by tab; `buildCellRangeTarget`). A rectangle keeps its size when resolved: it follows its
top-left cell by row/column key or fingerprint, and a changed value inside it is *stale*, an emptied one *deleted*.
A rectangle has no edit target (`EditDocumentElements` takes single cells).

## Executed
- `pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/csv-table.row2075.test.ts packages/shared/test/element-feedback.test.ts` (parser, sniffer, snapshot, rectangle target and resolution)
- `cd packages/ui && pnpm exec tsx --test test/csvGrid.row2075.test.tsx` (3 pass: window math, 5,000 rows render as under 300 cells, pinned first row, dragged rectangle, scroll)
- Real Electron: `tests/fixtures/feedback-viewers.row2075.mjs` (receipt `row2075/electron`).

## Not run
- Files over 10,000 rows or 200 columns are truncated (marked in the viewer).
