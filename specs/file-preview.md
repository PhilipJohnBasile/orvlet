
## Tables (row 2479)

A `.csv` or `.tsv` file opened in the preview shows as a table (`DelimitedTablePreview`, parser `lib/delimitedTable.ts`): quoted
fields may hold the delimiter, line breaks and doubled quotes; cells are text, never markup. Bounds: 1 MiB, 1,000 rows,
64 columns, 512 characters per cell; what is left out is counted under the table. **Source** shows the file as written
and **Table** returns. Not built: sandboxed HTML and Excalidraw previews, and Word/sheet previews in chat messages.
Tests: `packages/ui/test/delimitedTable.row2479.test.ts`, `packages/ui/test/delimitedTablePreview.row2479.test.tsx`.

## Reading files in the preview pane


The file preview offers Preview and Source for complete notebook files. Preview uses the existing
inert notebook cell renderer. Stream output keeps the last carriage-return frame per line and
empty tracebacks show the exception name and value. Invalid notebook JSON retains source access. Partial or oversized reads follow the existing file preview limits.

PDF annotation links may navigate to a page in the same document or hand an HTTP(S) URL to
the platform. Page re-rendering during a panel resize preserves the reading position.
During prose reflow the timeline holds the visible character while the reader is away from the
bottom. Preserve the same caret through a sidebar or window resize and the delayed virtual row
measurements that follow. Wheel or key input which leaves the reader in place must not erase
the saved caret. User scrolling takes priority over a pending correction.

An editable local Markdown file may change one task marker at its parsed source offset. The
ordinary version-checked save path owns the write. Read-only, partial, and remote views are inert.
Web startup tolerates translated text nodes displaced before React removes or inserts a sibling.

## Extended local file previews (row 3293)

`PreviewPane` reads binary preview files through the owning workspace's `IFileService.readBinaryPreview`
(25 MiB cap) and renders derived read-only views in `PreviewPaneExtendedContent` using pure shared
parsers (`@orvlet/shared/extended-file-preview`, `@orvlet/shared/sqlite-readonly-reader`) without
mutating disk state or executing untrusted code:

- **OpenDocument (`.odt`, `.ods`, `.odp`):** bounded ZIP and safe XML parsing (external DOCTYPE
  ignored without resolution, internal DTD/ENTITY declarations rejected, depth cap 100, node cap
  100,000). `.odt` renders sanitized document HTML with bounded inline images and table spans;
  `.ods` renders multi-sheet tables honoring repeated rows/columns and covered merged cells (up to
  100 sheets, 500 rows, 50 columns, 10,000 chars/cell); `.odp` renders slide pages with notes.
- **Rich Text Format (`.rtf`):** bounded parser (8 MiB max, depth cap 100) handling code pages
  (`\ansicpg`, `\fcharset`, `\cpg`, `\mac`), Unicode escapes (`\uN`/`\ucN`), hex bytes, formatting
  runs, and page breaks while skipping hidden/deleted/metadata destinations.
- **EPUB (`.epub`):** reads `META-INF/container.xml`, resolves percent-encoded OPF rootfile and
  spine chapters with path-traversal rejection, strips executable/active elements, and embeds
  dimension-checked chapter images.
- **Multi-IFD TIFF (`.tif`, `.tiff`):** validates little/big-endian TIFF headers, walks the full
  IFD chain with cycle protection and EXIF/GPS sub-IFD checks, decodes uncompressed, LZW, Deflate,
  and PackBits strips across WhiteIsZero (preserving alpha without double inversion), BlackIsZero,
  RGB, and Palette photometric formats (8/16-bit, 32M pixel cap), and renders pages on canvas with
  page navigation and metadata.
- **Font specimens (`.ttf`, `.otf`, `.woff`, `.woff2`):** validates font magic headers (10 MiB cap),
  extracts SFNT metadata (`name`/`maxp` when uncompressed), and displays a multi-size specimen in a
  sandboxed `<iframe sandbox="">` with `default-src 'none'; font-src data:; style-src 'unsafe-inline'`.
- **Archive explorer (`.zip`, `.jar`, `.tar`, `.gz`, `.tgz`):** bounded decompression (`DecompressionStream`,
  entry cap 2,048, expansion ratio cap 200x above 64 KiB, 25 MiB expanded across all entries),
  encrypted ZIP entry rejection, folder navigation, and inline read-only UTF-8 text and raster
  image previews. Each entry read is limited to 8 MiB. Stored and deflated ZIP entries must
  match their declared output length, including zero. The selected entry owns the read and
  any image object URL. Back, switching files and unmounting cancel a pending worker read and
  revoke any URL. Delayed success or failure cannot change a later selection. A worker
  construction, message transfer or reply failure ends the loading state with a local error.
  Only environments without a Worker API use the direct parser fallback.
- **Read-only SQLite browser (`.sqlite`, `.sqlite3`, `.db`):** pure read-only SQLite 3 B-tree buffer
  reader (never executes SQL, triggers, or virtual tables; skips `sqlite_*` and virtual tables),
  displaying table selection and paginated rows (50 rows/page, up to 50 columns, 1,024 chars/cell,
  blobs rendered as `[blob: N bytes]`).

Desktop checks open the archive entry, verify decoded pixels and return to its listing. Check
an in-bounds large file, an over-limit refusal and a subsequent valid preview in the same
window. Verify merged sheet cells and truncation, pixels and metadata on multiple TIFF pages,
actual font loading, SQLite pagination without changing the database, and a round trip through
both notebook views. Record the dedicated preview worker separately from unrelated workers.

## Virtualized Markdown, large-file streaming, and delegated tooltips (row 3299)

- **Chunked Markdown (`@orvlet/shared/markdown-chunks`):** Markdown previews above 32 KiB split at
  column-0 top-level block boundaries while preserving frontmatter, code fences, `<details>`/`<table>`
  wrappers, display math, and shared link definitions, rendering via `@tanstack/react-virtual`.
  Individual blocks exceeding 128 KiB render as plain `<pre>` source. With focus on the preview
  or its Markdown, Cmd/Ctrl+A and native Edit → Select All select the chunk container's contents
  without moving focus or mounting the other chunks. The native command can arrive without a
  renderer keydown. Only a trusted document selection start outside a pointer drag can take that
  route. Another surface's selection, a selection crossing surfaces, and controls with their own
  selection retain browser behavior. Select All with focus outside the preview remains page-wide.
  Selecting the document alone does not copy its source. An explicit Copy of that exact range
  writes the original file text, including unmounted chunks and frontmatter. Partial and page-wide
  ranges copy normally. Editable task checkboxes map chunk offsets back to exact file offsets.
  The splitter indexes eligible one-line link definitions in document order, within the existing
  16 KiB budget. The first definition for a label wins after case and whitespace normalization.
  Each mounted chunk receives that same index separately from its Markdown source. Streamdown
  resolves full, collapsed and shortcut references through ordinary link and image rendering.
  Definitions stay invisible, including when they live in the currently mounted chunk. Unknown
  references stay literal. Fenced code, display math, footnotes and inline code retain their normal
  handling. Changing a definition refreshes visible references even when their chunk text is
  unchanged. An indivisible chunk above the plain-source limit takes the same fallback when it
  is the file's only chunk. Copy and task offsets always use the original document.
- **Static-island Markdown (`staticMarkdownIslands.ts`):** Pure static prose HAST subtrees serialize
  to WeakMap-cached HTML while links, file citations, images (with remote-image approval guards),
  math/KaTeX copy nodes, code blocks, and interactive task checkboxes remain live React islands.
  In chat, the post-sanitization renderer collapses prose inside paragraphs, headings, list items,
  and expandable quotes before React elements are allocated. Web link labels without an opening
  callback may be cached with their surrounding prose. Routed links retain their workspace
  or external-opening behavior. Only allowlisted prose tags and attributes may enter cached HTML.
- **Streaming `>256 KiB` read-only viewer (`PreviewPaneLargeFileContent`):** Non-binary text files
  exceeding the initial 256 KiB slice up to 16 MiB stream incrementally via `IFileService.readFileRange`
  into a virtualized read-only line/delimited viewer, keeping the first slice responsive immediately
  and aborting stale reads on navigation or unmount. Reads are capped at 256 KiB per request.
  Short reads continue from the received offset. An oversized response or premature EOF stops
  the preview with an error. If the initial slice ends inside a UTF-8 character, the viewer
  decodes its bytes again with the streaming decoder. A dedicated worker decodes follow-up
  ranges and indexes their line boundaries once, including UTF-8 and CRLF splits across reads.
  For typical log lines the worker jumps from one delimiter to the next. It switches to
  a linear scan for dense line endings. The renderer retains the original text chunks
  for Copy all and materializes only visible lines. Switching paths resets the viewer.
  Display at most 250,000 lines, count omitted lines, and stop the worker on navigation, errors,
  and completion. Full-text editor loading requires explicit
  Edit opt-in. Files above 16 MiB show the file-too-large notice.
  After a successful editor save, the read-only preview starts with a fresh bounded
  slice from the saved file. Its byte count, total size and truncation flag follow
  the file on disk, even if it crossed the streaming threshold or changed line endings.
  The Markdown preview of an unsaved draft uses the draft alone. Late saves from
  a different file or workspace must leave the current preview alone.
  In a mixed transcript, verify virtualization at the top, middle and bottom with at
  least 32 conversation turns. Check the selected math source through the document
  copy handler and observe the exact remote image request at the Main boundary only
  after approval. Report continuous scrolling separately from large jumps and record
  per-frame latency, long tasks and typing time.
- **Delegated tooltips (`SharedTooltipProvider`):** Long conversation surfaces mount one shared
  tooltip popup (`ConversationTimeline`) consumed by `ControlHintTooltip` instead of one Radix root
  per message action or chip, preserving standalone Radix fallback outside a provider.

## Progress while parsing partial Markdown (row 3317)

Chat and previews share the Markdown block parser. Every pass consumes at least one source
line. A line that resembles a block opener but does not form one starts a paragraph, including
an incomplete heading or a partial display formula. A closed `$x$` on one line renders as
display math when math is enabled. Delimiters remain literal when it is disabled. Preserve
the following prose, fenced code, source positions and links at all streaming boundaries.
Exercise the original mixed answer and each part independently in a disposable desktop profile.

## Multi-range file links and Shadow-DOM line highlighting (row 3317)

- **Multi-range link parsing (`packages/ui/src/lib/markdownFileLink.ts`):**
  `parseMarkdownFileLinkTarget` and `resolveMarkdownFileLink` preserve structured 1-based
  `lineRanges: MarkdownFileLinkLineRange[]` (`{ startLine, endLine }`) alongside `lineNumber`
  (first range start) and `columnNumber`:
  - `:42` parses as `[{ startLine: 42, endLine: 42 }]`;
  - `:10-20` parses as `[{ startLine: 10, endLine: 20 }]`;
  - `:10-12,40-45` parses as `[{ startLine: 10, endLine: 12 }, { startLine: 40, endLine: 45 }]`;
  - `#L10`, `#L30-L35` (or `#L30-35`), `#L10C5`, and `#L10C5-L20C12` preserve start/end lines and
    optional starting `columnNumber`;
  - `:line:column` parses as a single-line range with `columnNumber`.
  Overlapping or duplicate parsed line ranges are normalized and merged cleanly
  (`mergeMarkdownFileLinkLineRanges`). The colon-range matcher activates only when the suffix
  consists solely of digits, `-`, and `,`, leaving drive prefixes (`C:/...`), ordinary
  colon-containing filenames, percent-escape preservation, and opened-file `baseDirectoryPath`
  resolution unchanged.
- **Opening a citation in the desktop.** Carry the parsed ranges and the workspace's remote
  identity through the message button and the preview tab, including the file-stat fallback.
  Opening the same file again replaces its selection with a fresh focus request. A plain file
  link clears previous citation highlights. Explicit Go to line supersedes a citation. Discard
  unsafe integer coordinates before selector generation and clip ranges to available lines.
  The Markdown link rewrite must preserve all ranges through sanitization and resolution.
  Preserve the first line and column for external editors.
- **Shadow-DOM multi-range highlighting and one-shot focus (`packages/ui/src/components/ui/code-viewer.tsx`):**
  `CodeViewer` accepts `focusedLineRanges` (mutually exclusive with code-review `focusedRange` and
  yielded while an active comment draft exists) and `onFocusRequestApplied(requestId)`:
  - Overlapping or duplicate ranges are merged and deduplicated before splitting into primary and
    extra ranges (`mergeCodeViewerLineRanges`) so native `selectedLines` covers the merged primary
    range and `codeViewerExtraSelectedLinesCss` never duplicates lines already selected natively,
    capped at 2,000 unique lines (`CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT`) so selector size remains
    bounded.
  - Scrolling centers the full focused span (first range start to maximum end line) when it fits in
    the viewport, or aligns the first focused line to the top when taller, without altering
    `scrollLeft`.
  - A one-shot guard ensures each `focusRequestId` scrolls and invokes `onFocusRequestApplied` at
    most once per request so subsequent refreshes or theme changes do not jump the viewport.
- **Verification:** `packages/ui/test/fileLinksSelectionAndShortcuts.rows3317-3318.test.tsx`.
