# Reading documents: Word, Excel, PowerPoint, CSV, TSV, archives, SQLite and PDF

The agent's `Read` tool returns the text of Office Open XML documents instead of refusing a binary
file, so a task can work with the documents users actually keep in their projects. PDFs are read
natively for models with PDF input and as extracted text for every other model (`read-pdf-text.ts`).

## Formats

| Extension | Returned text |
| --- | --- |
| `.docx`, `.docm` | paragraphs in document order (headings as `#`, list items as `- `), tables as Markdown tables; headers, footers, comments and tracked deletions are left out |
| `.xlsx`, `.xlsm` | one `## Sheet: <name>` section per sheet, its used cells as a Markdown table (shared strings, inline strings, numbers, booleans and cached formula results; formulas themselves are not evaluated) |
| `.pptx`, `.pptm` | one `## Slide N` section per slide in presentation order with its text frames, then its speaker notes under `Notes:` |
| `.csv`, `.tsv` | read as text exactly as before (line numbers, `offset`/`limit`, editable); a first line notice gives the row count and column names |
| `.pdf` with a model that accepts PDF input | the PDF pages, as before (`read-pdf.ts`) |
| `.pdf` with every other model | page text in reading order, each page under `--- Page N ---`, including forms flattened into the page |

## PDF text

- `Read` returns extracted text for a PDF when the model's input format does not accept PDFs, so a
  text-only model never receives `%PDF-` bytes. Models with PDF input keep the native path and the
  `pages` parameter.
- Extraction is the bundled `orvlet-pdf-text` helper (`packages/desktop/native/pdf-text/main.swift`,
  `--reading-order`, plus optional `--structured` output). It reads the PDFKit text layer and recognizes
  pages without one with Vision. Text lines are ordered top to bottom and then left to right by their
  visual bounds, so a form whose content stream draws all labels first and its field appearances later
  still reads as field rows. With `--structured` (and for OCR text layers when `RecognizeDocumentsRequest`
  is available on ANE), it extracts Markdown tables, lists, headings and deduplicated paragraphs, falling
  back cleanly to `RecognizeTextRequest` / `VNRecognizeTextRequest`. `--- Page N ---` marks every page,
  including an empty page, so the model can cite a page.
- The helper is resolved from `ORVLET_PDF_TEXT_HELPER_PATH`; a build without it returns a clear
  "PDF text extraction is not available" error instead of raw bytes. The output is capped at the
  Read token budget; a larger PDF is refused with a request to read a narrower part.

- Extraction is Orvlet's own code (`apps/orvlet-cli/packages/core/src/tool/handlers/read-office.ts`):
  a bounded ZIP reader over the file's bytes (read through the `FileSystemPort`, so remote workspaces
  read on their own Host) with `node:zlib` inflate, and a small XML scanner. No document library is
  added to the agent. The renderer's preview libraries (`docx-preview`, the XLSX preview) render
  HTML in the browser and are not usable in the agent process; they are unchanged.
- Legacy binary formats (`.doc`, `.xls`, `.ppt`) are not extracted; Read reports that the format is
  not supported and suggests saving it as the Open XML format.

## Limits

- Input file: at most 20 MiB. ZIP entries: at most 2,000; the entries read together at most 64 MiB
  uncompressed; each XML part at most 32 MiB uncompressed. A file over a limit is refused with a
  message naming the limit (no partial read of a ZIP bomb).
- Spreadsheets: at most 50 sheets, 5,000 rows and 100 columns per sheet are rendered; the rest are
  counted in a note.
- The extracted text then follows the normal Read rules: `offset`/`limit` select lines of the
  extracted text, and the whole-read output keeps the Read size and token caps.
- The result is marked as extracted text ("Text extracted from report.docx; formatting, images and
  embedded objects are not included"). Because it is not the file's bytes, the read does **not**
  enter the read-file state: `Edit` and `Write` of such a file still require a real read and are
  refused, so extracted text can never be written back over a document.

## Verification

- `apps/orvlet-cli/packages/core/test/read-office.test.ts`: generated `.docx`, `.xlsx` and `.pptx`
  fixtures (built in the test with `node:zlib`), paragraph/heading/list/table extraction, shared and
  inline strings, sheet and row caps, slide order and notes, ZIP limits and corrupt files,
  `offset`/`limit`, the CSV notice and that Office reads do not enter the read-file state.
- Real app: a local model reads a small generated `.docx` and `.xlsx` and answers from their
  contents.
- Images (`.png`, `.jpg`, `.gif`, `.webp`): Read returns the image to the model, scaled so neither
  side exceeds 2000 pixels and within the base64 budget; a model without image input receives a
  local vision description when an eligible helper is configured (see provider-neutral-models.md,
  "Local vision assist"), otherwise an explicit unread-image note.
  `apps/orvlet-cli/packages/cli/test/read-image-e2e.test.ts` runs the
  built CLI against a scripted model: a small PNG arrives unchanged as an image part, a 3000×1500 PNG
  arrives within the limit with its aspect ratio, and a text-only model receives the note instead.

## Archives and SQLite databases

`Read` also summarizes two binary formats that projects commonly contain, instead of failing on
them as binary text. Like Office documents, the summary is not the file's bytes: it never enters
the read-file state, so `Edit` and `Write` of such a file still require a real read and are
refused. The code is Orvlet's own (`read-archive.ts`, `read-sqlite.ts` next to `read-office.ts`);
no archive or database library is added to the agent, and nothing is extracted to disk or executed.

| Extension | Returned text |
| --- | --- |
| `.zip`, `.jar`, `.war`, `.whl` | a listing: entry count, then one line per entry with its uncompressed size and path (folders end in `/`) |
| `.tar`, `.tar.gz`, `.tgz` | the same listing from the tar headers (ustar prefixes, GNU long names and PAX `path` records are honored; links show their target) |
| `.sqlite`, `.sqlite3`, `.db`, `.db3`, `.s3db` | the schema (every `CREATE` statement), then one `## Table <name> (N rows)` section per table with its first 20 rows as a Markdown table |

- **Detection.** The extension selects the reader; the content must also match (the ZIP end
  record, a tar header checksum, the 16-byte SQLite header). A `.db` file that is not SQLite is read
  as before (text, or the normal binary refusal).
- **Archives are listed, not unpacked.** Member contents are never decompressed or returned (a
  `.tar.gz` is decompressed in memory only to walk its headers). To read a member, the model uses
  a shell command, which keeps the normal shell approvals and the command sandbox.
- **SQLite is parsed, never opened.** The database file is read as bytes through the
  `FileSystemPort` (so remote workspaces read on their own Host) and its B-trees are walked by a
  small read-only parser: no SQL engine runs, no journal or WAL is created, no lock is taken, and
  a database another program is writing is never disturbed. Rows are table rows (`rowid` tables);
  an `INTEGER PRIMARY KEY` column shows the row id. `WITHOUT ROWID` tables and virtual tables list
  their schema only. Changes still in a `-wal` file next to the database are not included, and the
  result says so when that file exists and is not empty. Values: text is cut at 200 characters,
  blobs read `<blob N bytes>`, `NULL` reads `NULL`.
- **Limits.** Input file: at most 64 MiB (larger files are refused with a message that names the
  limit and suggests the shell: `unzip -l`, `tar -tzf`, `sqlite3`). Archives: at most 10,000
  entries are listed (the rest are counted); a `.tar.gz` may expand to at most 256 MiB. SQLite: at
  most 100 tables are shown with rows; a B-tree walk visits each page at most once (a damaged or
  cyclic file is refused, not looped over). The text then follows the normal Read rules
  (`offset`/`limit` select lines; the token cap applies).
- **Permissions.** These are ordinary Read calls: the same path rules, secret-file guard and
  project rules apply as for any file. Known limit: an application's SQLite store whose name is not
  on the secret-file list (for example a browser profile's `Cookies` or `Login Data`) is read like
  any other file when the model is given its path; browsers encrypt those values.

### Verification (archives and SQLite)

- `apps/orvlet-cli/packages/core/test/read-archive-sqlite.test.ts`: ZIP and tar/tar.gz fixtures built
  in the test (long names, folders, symlinks, damaged files, the entry cap); SQLite fixtures created
  with `node:sqlite` in the test (several tables, `INTEGER PRIMARY KEY`, NULL/real/blob/long text,
  a table large enough for interior and overflow pages, a view, an index, a `WITHOUT ROWID` table),
  the `-wal` note, a `.db` that is not SQLite, and that these reads never enter the read-file state.

## Other binary files

A file that no reader above recognizes and whose bytes are not text is refused plainly, never
decoded into the model's context:

- **Detection is by content**, in the file-system adapter (`adapters/src/fs/text-metadata.ts`):
  a NUL byte, or control bytes above the binary threshold, make the read fail with the port
  error code `binary`. A file that is text in an encoding Orvlet cannot decode stays the
  separate `unsupported` refusal; the two are never merged into one message.
- **`Read`** reports that the file is binary and cannot be shown as text (recoverable error
  `read_file_binary`), so the model can choose a shell inspection instead of retrying. Nothing
  enters the read-file state.
- **`Edit`** refuses with `EditErrorCode.BINARY_FILE` and leaves the file unchanged; **`Write`**
  refuses to replace an existing binary file with text (`write_file_binary`) and leaves it
  unchanged. Creating a new file, and tools that write bytes on purpose (for example generated
  images), are unaffected.

Verification: `apps/orvlet-cli/packages/core/test/read-binary-guard.test.ts` (the three tools
against a binary port error) and `apps/orvlet-cli/packages/adapters/test/text-metadata-binary.test.ts`
(content detection: NUL and control-byte binaries refused as `binary`, plain UTF-8 still decodes).
Real app (2026-10-30): `tests/fixtures/binary-file-refusal-real-app.row2336.mjs` runs a scripted
model in the built desktop that calls Read, Edit and Write on the same `.bin` file; the transcript's
three failed tool rows carry the plain refusals, the model receives the tool errors, and the file's
SHA-256 is unchanged.

## Full video analysis

See [Full video understanding](video-understanding.md) for complete-timeline attachment processing, local transcription, bounded visual sections, progress and saved reports. This is separate from the single-request short-clip input limits.

## PowerPoint masters, read-only inspection (row 1527, slice 1)

`inspectPptxTemplate(archive)` in `packages/shared/src/pptx-template-inspection.ts` reads a
user-selected `.pptx` reference through the existing `OfficeArchive` (bounded ZIP and XML reader) and
reports: slide size; slide count; each slide master with its layouts (name, type, placeholder types and
indexes) and theme (name, major and minor fonts); referenced typefaces; notes-slide, media, chart and
embedded-object parts; external relationship targets; and parts this release cannot round-trip.

- It never writes, never fetches an external target and never resolves a remote font. External
  targets are listed as data only.
- Embedded objects, ActiveX or control parts and macro projects are listed under `unsupported` with a
  reason. Their presence means a future editable revision must disclose them rather than drop them.
- It is not an editable revision; "Template-preserving revisions" below writes those.

Verification: `tests/pptx-template-inspection.test.ts` (synthetic packages with two layouts, a theme,
notes, media, an embedded workbook and an external link).

## Template-preserving revisions (row 1527)

`revisePptxTemplate(source, request, options)` in `packages/shared/src/pptx-template-writer.ts`
(with `pptx-template-package.ts`, `pptx-template-slides.ts` and `pptx-template-charts.ts`) computes an
editable revision of a user-selected `.pptx` reference in memory;
`revisePptxFile(...)` in `packages/shared/src/pptx-template-node.ts` owns the file side. The user
surface is `orvlet deck inspect <reference>` and `orvlet deck revise <reference> --plan <plan.json>
--out <revision>` (`apps/orvlet-cli/packages/cli/src/deck-command.ts`). There is no Python or other
runtime dependency.

Request (all parts optional; applied in this order, all or nothing):

1. `textUpdates`: replace the paragraphs of a named text shape on a reference slide (reuses
   `editPptxObjects`, which keeps paragraph and run properties).
2. `figureUpdates`: replace the image of a named picture on a reference slide. The new PNG or JPEG
   is added as a new media part (a part shared with other slides is never overwritten), fitted
   inside the picture's existing frame preserving its aspect ratio, and its alternative text records
   the description and source. A `source` is required.
3. `chartUpdates`: replace the series names, categories and values of a named chart. The chart's
   cached values and the cells its formulas reference in the embedded data workbook are updated
   together so the chart stays editable in the presentation app. Changing the number of series or
   points is refused (it would need new ranges). A `source` is required.
4. `newSlides`: create slides from a master (by name; an unnamed master by its theme name, as
   PowerPoint shows it) and one of its layouts. Each fill names a layout placeholder by type and/or
   index; text placeholders are written with an empty `spPr` so position, size, typography and
   spacing are inherited from the layout and master. A picture goes into a `pic`, `obj` or `body`
   placeholder, fitted into the placeholder's box. Notes create a notes slide from the reference's
   notes master (refused when there is none).
5. `removeSlides`: leave reference slides out; slides, notes, charts, embedded workbooks and media
   no longer reachable from the package root are removed with their content-type overrides.

Provenance: each figure or chart update appends `… source: <source>` to the slide's speaker notes
(creating them if needed) and is listed in the report.

Invariants:

- Every part not named in the report's `changedParts`, `addedParts` or `removedParts` is copied byte
  for byte; masters, layouts, themes and the notes master are never rewritten. Unsupported parts
  (macros, controls, other embedded objects) are copied unchanged and listed under `unsupported`.
- External relationship targets are kept and never fetched; each is listed under `warnings`.
- Fonts: the report lists every typeface named by masters, layouts, themes, slides and notes, and
  which of them are missing from `availableFonts`. The CLI reads installed families from the
  standard font folders (name tables only, asynchronous reads). Missing fonts are disclosed, never
  downloaded or embedded; embedded font parts are copied unchanged.
- The output is re-inspected before it is returned; a structural mismatch produces nothing.

File side (`revisePptxFile`): the output must be a different path with the reference's extension
(`.pptx` or `.pptm`); the reference is read once and never written. The revision is written to a
temporary file in the output directory, flushed, and renamed into place only if the signal has not
aborted, the reference's size, modification time and SHA-256 are unchanged, and the output does not
exist (unless `overwrite`). Any failure removes the temporary file and leaves no output. The CLI
maps Ctrl-C to the abort signal. Exit codes: 0 written, 1 usage, 2 refused.

Not covered: changing a chart's shape, editing SmartArt, tables, embedded OLE objects or linked
(external) images, creating masters or layouts, font embedding, and opening the result in
Microsoft PowerPoint (an owner step).

Verification: `tests/pptx-template-writer.row1527.test.ts` on the synthetic two-master reference
`tests/fixtures/pptx/multi-master-reference.row1527.pptx` (generated by
`tests/fixtures/pptx/make-multi-master-reference.row1527.py`). Independent reading with python-pptx and
openpyxl (`tests/fixtures/pptx/verify-revision.row1527.py`) and LibreOffice rendering are recorded
in `docs/parity-workstreams/receipts/ledger-close-20261017/row1527.md`.
