# Compare documents into a table

## Goal

The user picks several files of the project (PDF, Word, Excel, PowerPoint, text, Markdown, or a
scanned image), names the columns they care about (or lets the model propose them), and the agent's
model extracts one row per file. The result is a comparison table: shown in the dialog, exportable
as CSV, and openable as a Markdown artifact of the current task.

## Ownership and data flow

```text
command palette "Compare documents…" → DocumentComparisonDialog (visible workspace, current task)
  pick 2–20 files, columns, a configured model
  UI hook: suggestColumns once; extractRow per file, one after another (fan-out, bounded)
    Host (IDocumentComparisonService, `documentComparisons`, the Host that owns the workspace):
      validate workspace path + identity → read the file inside that Host's project → text →
      IOrvletAgentService.generateWorkspaceText with the user's selected model and a
      `record_row` tool (structured output) → validated row
  table → Export CSV… (IPlatformService.saveFile) · Copy as Markdown · Open as artifact
    Open as artifact: Host saveTable → Markdown file in the Orvlet data folder → artifact tab
```

- **Pure logic**: `packages/shared/src/document-comparison.ts`: limits, the column and row schemas,
  the `record_row` tool schema and prompt, answer parsing, CSV and Markdown rendering.
- **Host**: `packages/services/src/document-comparison/`, registered on every Host (a remote
  project's files and its selected provider/model are handled by its owning remote Host). Every
  request carries the workspace path and trimmed identity; a filesystem path alone never selects a
  remote project.
- **UI**: `packages/ui/src/document-comparison/`. The table lives in the dialog's memory until it is
  exported or opened as an artifact; nothing is stored otherwise.

## Choosing files and columns

- Files are chosen from the project's files (the workspace file search the Quick Open uses), 2–20,
  shown relative to the project.
- Columns: 1–12 names of 1–60 characters, entered one per line or comma-separated, duplicates
  removed (ignoring case). **Suggest columns** asks the model for up to 8 column names from the
  first three files' opening text (at most 6,000 characters each) and fills the field; the user can
  edit them before comparing. The user selects from models configured for that workspace; no
  provider/model is inferred or downloaded by document comparison.

## Reading a document (Host)

- The path is relative to the project (an absolute path must be inside it). After `realpath` the
  file must stay inside the project's real root and be a regular file of at most 20 MiB. Files that
  may contain secrets (`isSecretFilePath`) are refused.
- By extension: `.docx`, `.xlsx`, `.pptx` through the Office text extraction worker (30 s budget);
  `.pdf` through the bundled PDF text helper (text layer, with OCR for scanned pages) and images
  (`.png`, `.jpg`, `.jpeg`, `.tiff`, `.heic`) through its OCR, when the helper is available (otherwise
  "PDF text extraction is not available on this host."); other files as UTF-8 text when their first
  8 KiB contain no NUL byte ("Not a text document." otherwise).
- At most 60,000 characters of text are sent; a longer document is cut and its row says
  "Only the first 60,000 characters were read."

## Extracting a row

- One `generateWorkspaceText` request per file (query source `document_comparison`, at most 2,000
  output tokens), through the workspace agent's normal provider path, including the provider's
  privacy filter (`specs/privacy-filter.md`). The request offers one tool, `record_row`, whose input
  schema has one string property per column (`c1` … `cN`, each described by its column name), all
  required. The instructions ask for values stated in the document only, at most 300 characters each,
  and an empty string when the document does not say.
- The row is the first `record_row` call's input; a model without tool calls may instead answer with
  one JSON object of the same keys. Anything else fails that row with "The model did not return a
  row." Values are trimmed and cut to 300 characters. A failed row keeps its error and the others
  continue; **Retry** reruns one row.
- Files run one after another; **Stop** cancels the request in flight (`cancelGenerateText`) and
  leaves the finished rows.

## Output

- The table has a **File** column (relative path), the chosen columns, and a **Status** column. It
  shows one row per file, with failed and truncated rows called out in the status.
- **Export CSV…** writes RFC 4180 CSV (UTF-8, CRLF, every field quoted when it contains a comma,
  quote or line break; a cell starting with `=`, `+`, `-`, `@`, tab or carriage return is prefixed with
  `'` so spreadsheets do not run it as a formula) through `IPlatformService.saveFile`.
- **Copy as Markdown** copies a Markdown table (pipes and line breaks escaped).
- **Open as artifact** (needs an open task in the project): the Host writes the Markdown table to
  `{dataRoot}/comparisons/<taskKey>/<name>-<time>.md` (private file) and the dialog opens it as an
  artifact tab of that task (`specs/artifacts.md`), with versions, Print / Export PDF and the other
  artifact pane features.

## Failure semantics

The dialog checks the Host's `documentComparisons` channel before enabling comparison. A Host of an
earlier build has no such channel; the dialog reports that it cannot compare documents. Logs carry
counts, sizes and durations only, never paths, document text or model output.

## Verification

- `tests/document-comparison.test.ts`: the pure parts (column parsing, tool schema, answer parsing
  from a tool call and from JSON text, CSV quoting and formula guard, Markdown escaping); the Host
  service over a scratch project (text and `.docx` reading, containment with `..`, absolute paths
  and a symlink leaving the project, secret files, NUL bytes, size limits); `extractRow` through an
  injected `generateWorkspaceText` that records the request (tool schema, query source, document
  text) and returns a scripted `record_row` call; `saveTable` writes the Markdown under the data
  folder only.
- `packages/ui/test/documentComparison.test.tsx`: the dialog runs rows in order, shows a failed row,
  and exports CSV through the platform `saveFile`.

## Opening a comparison source

A completed comparison row offers its original project file as an explicit source-link button. The dialog resolves only paths that remain in its selected-file list; failed and pending rows are plain text. The link invokes the window's existing code-viewer callback and carries the comparison workspace path, trimmed identity, and exact remote session ID. The existing preview Host performs its normal file access checks. Opening a source does not rerun extraction, modify source bytes, change permissions, or launch an external application.

The result table remains dialog-owned; the preview remains the existing side-pane owner's responsibility. The callback is unavailable while the current workspace is read-only. CSV and copied Markdown retain their exact existing bytes. Generated comparison artifacts retain the table and add bounded structured source provenance in an escaped Markdown comment: original workspace path/identity and safe relative paths of completed rows only. They persist no remote lease. The artifact renderer validates that provenance against its authoritative tab workspace and offers source-link buttons beside the table. It uses the tab's current exact remote session lease and task ID through the existing App preview callback; a mismatched active owner disables the links. Old artifacts without provenance keep their existing rendering. No remote source is opened through a local external-file fallback.

Verification must activate a successful source link, observe the public viewer target, retain exact workspace/remote identity, reject foreign/unselected result paths and failed rows, and confirm exports and extraction call counts are unchanged.

### Reopen a saved comparison

For an open local task, Compare documents offers **Open saved comparison…** through the existing platform-owned native file chooser. Cancel leaves the pane unchanged. Choosing an existing Markdown comparison opens its exact stored file through the existing artifact opener; it does not generate another comparison, rewrite the file, or register a fabricated task output. The asynchronous chooser result is discarded if the task, workspace identity/path, exact remote lease, or artifact opener changes. Local native paths are not offered for remote tasks. Artifact source links continue to require the saved provenance to match the current workspace and the current authoritative task/lease.

### Saved-comparison chooser ownership

Only a local authoring target may invoke the native saved-comparison chooser. A remote workspace identity remains remote when its session lease is absent or unavailable; it must never offer a local native path as fallback. Use the existing local-target predicate rather than testing lease presence alone.

Each chooser invocation snapshots task ID, workspace path and normalized identity key, exact opaque remote-session bytes, platform and artifact-opener references and their invoked callbacks. The result may open the artifact only while that same mounted dialog owner is current. A newer chooser request, any owner or callback change, owner change-and-return, or unmount invalidates the old result; mutations to an existing target/opener object cannot rewrite the captured admission. Cancellation and stale completion leave the pane unchanged. Failure notifications are also suppressed after invalidation. This fence owns pending chooser admission only and does not add task state or override normal artifact/file access checks.

The App's existing RPC-target projection trims workspace identity but preserves every nonempty remoteSessionId byte. Whitespace-only absent leases may use the existing explicit fallback; nonempty leases are never canonicalized. Live and artifact source callbacks receive that exact lease. This correction does not alter authentication, create remote sessions, or claim that downstream legacy protocol schemas preserve opaque whitespace.
