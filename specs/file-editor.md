# Editing files in the Files pane

## Goal

A text file opened from the file tree can be edited in place in its side-pane tab, saved with ⌘S,
searched with ⌘F, reloaded, and compared with what is on disk. Saving never silently overwrites a
change someone else (usually the agent) made after the file was opened, never writes outside the
workspace, and never keeps a file open between operations.

This extends the file viewer of `specs/review-and-diff.md`. The side-pane layout is unchanged
(`specs/side-pane-layout.md`): the editor is the existing `code-viewer` tab for a `file` source.

## Ownership

- The **Host that owns the workspace** reads and writes the file: the window's Local Host for a
  local workspace, the remote Host for a remote workspace. The renderer reaches it through the
  workspace's own `fileService` (`useWorkspaceServices(workspacePath, remoteSessionId,
  workspaceIdentity)`), so a remote workspace is edited by the remote Host and routed by
  `workspaceIdentity?.trim() || workspacePath`. Main takes no part.
- The **draft** (unsaved text, the version it is based on, the line ending) belongs to the
  renderer. It is kept in memory per window in `useFileEditorDraftStore`
  (`packages/ui/src/lib/fileEditor.ts`), keyed by
  workspace key and absolute path, so switching tabs or closing and reopening the tab keeps unsaved
  text; it is lost when the window closes. It is never written anywhere except by Save.

## Host operations (`IFileService`)

Both operations take `{ workspaceRoot, path }`, both absolute. All I/O is asynchronous; each call
opens the file, reads or writes it and closes it before returning.

- **Containment.** The Host resolves `realpath(workspaceRoot)` and `realpath(path)` and refuses
  (`refused`, "Only files inside the project can be edited.") when the real file is not strictly
  inside the real workspace root (so a symbolic link cannot lead outside it), or when any segment of
  its path relative to the root is `.git`. Only existing regular files can be edited; creating a
  file is not part of this feature.
- `readWorkspaceTextFile` returns `{ status: "ok", path, content, version }`, or `missing`,
  `binary` (a NUL byte in the first 8 KiB, or bytes that are not valid UTF-8 and would not survive a
  round trip), `too-large` (over 2 MiB; `size`, `limit`) or `refused`. `version` is
  `{ sha256, size, mtimeMs }` of the bytes that were read.
- `writeWorkspaceTextFile({ workspaceRoot, path, content, expectedSha256, overwrite? })`:
  1. Validates containment and that the content is at most 2 MiB as UTF-8.
  2. Reads the current file and compares its SHA-256 with `expectedSha256`. The content hash is
     the precondition; `mtimeMs` is reported but not trusted alone (a touch changes it without
     changing content, and two writes within the timestamp resolution keep it).
  3. When the hash differs (or the file is gone) and `overwrite` is not `true`, nothing is written
     and the result is `{ status: "conflict", current }`, where `current` is `{ content, version }`
     of the file on disk (`null` when it was deleted, content omitted when it is binary or too large).
  4. Otherwise it writes the UTF-8 bytes to a temporary file in the same directory
     (`.<name>.orvlet-<random>.tmp`, created exclusively, with the original file's permission
     bits), then renames it over the file, and returns `{ status: "saved", version }`. The
     temporary file is removed when anything fails. `overwrite: true` is sent only after the user
     chose **Overwrite** in the conflict prompt; it still requires containment.
- Saves of the same real path are serialized inside the Host, so two saves cannot interleave their
  check and rename. Between the check and the rename another process can still write; that window
  is the duration of one local rename and is accepted.
- Paths and outcomes may be logged; file contents never are.

### Shared undo history and export (row 1621)

The same Host owner keeps the shared undo history of saved versions, so one undo step can
reverse a save whoever made it (the editor, an approved MCP App proposal — specs/mcp-apps.md,
"Document co-editing from a side panel"). The editor view's own undo still covers unsaved
typing in a draft; this history covers what reached disk. Older Hosts may not implement these
operations (they are optional on `IFileService`).

- Every successful `writeWorkspaceTextFile` that changes the bytes records the replaced
  content in an in-memory history keyed by the file's real path: at most 50 versions and
  20 MiB per file (oldest dropped first), ending with the Host. A save clears that file's
  redo steps. Writes by other processes are not recorded.
- `undoWorkspaceTextFile({ workspaceRoot, path, expectedSha256 })` and the symmetric
  `redoWorkspaceTextFile`: serialized with saves of the same path. The file's current SHA-256
  must equal `expectedSha256`, else `{ status: "conflict", current }` and nothing is written
  (the same changed-on-write guard as a save). With no step to take the result is
  `{ status: "nothing" }`. Otherwise the recorded version is written back through the same
  temporary-file-and-rename write (permission bits kept), the replaced current content
  becomes the opposite direction's next step, and the result is `{ status: "saved", version }`.
- `exportWorkspaceTextFile({ workspaceRoot, path, targetPath, expectedSha256,
  expectedTargetSha256 })` copies the source file to `targetPath` (both absolute and
  contained like every operation here; the target's parent folder must already exist, the
  target must not be the source, and a target reached through a symbolic link out of the
  workspace is refused). `expectedTargetSha256` is the target's observed SHA-256, or `null`
  when it was absent. Inside the target's save queue the Host re-reads both files: a source
  that no longer hashes to `expectedSha256`, or a target that is no longer exactly as
  observed, is `{ status: "conflict", conflictOn }` and nothing is written. Otherwise the
  source bytes are written atomically (temporary file in the target's folder, renamed over
  it; an existing target keeps its permission bits, a new one is created with mode `0644`) and the result is `{ status: "exported", version }` of the target. Exports do
  not enter the undo history.

## Interface

- A text file opened from the file tree opens in the editor (`FileCodeViewerSource.openMode:
  "edit"`). A file opened from anywhere else opens in the viewer, whose header has **Edit** when
  the file can be edited (a `file` source inside the tab's workspace, not an image, PDF, Office,
  media or presentation file). **Done** returns to the viewer; it is refused while there are unsaved
  changes (the editor says to save or revert first).
- The read-only viewer's 256 KiB initial text slice is independent of the editor's 2 MiB full-text
  Host read. A non-binary file above 256 KiB and up to 16 MiB streams read-only chunks through
  `IFileService.readFileRange` in `PreviewPaneLargeFileContent` (files above 16 MiB show the viewer's
  size refusal), and this must never disable editing or hide **Edit** for a `file` source contained
  in the owning workspace. A tree-opened
  file remains in edit mode while the asynchronous viewer slice settles. FileEditor calls the
  existing owning Host's `readWorkspaceTextFile`; its binary, invalid UTF-8, containment, missing
  and over-2-MiB outcomes decide whether a draft can be loaded. Before the viewer settles, the
  Host must still refuse binary or unsafe files without creating an editable draft. Once the
  viewer identifies binary content, its existing binary gate remains in force. A file above
  2 MiB opened for editing shows the actual Host refusal; no larger read, draft or write is allowed.
  The viewer slice cap, singular draft owner, workspace identity routing and stale-result guards
  remain unchanged. There is no persistence migration.
- The editor is a CodeMirror 6 view (MIT, `@codemirror/*` pinned in `packages/ui/package.json`) with
  the code font and size of Settings → Code preview, no spell checking and no autocorrection. It is
  loaded lazily with the editor tab, so the viewer, diffs and the rest of the app do not load it.
  Read-only views (viewer, diffs, chat code blocks) stay on Shiki and are unchanged. Tab inserts one
  indentation unit (two spaces, or a tab when the file is indented with tabs), Shift+Tab removes one
  level; after Escape the next Tab (within two seconds) moves focus out of the editor, and ⇧Tab
  after Escape moves it backwards, so keyboard users are never trapped. The Escape is noticed by a
  highest-precedence DOM handler before any key binding runs, so it works while the find panel, a
  completion list, ghost text or Vim mode also uses Escape (Vim still leaves insert mode). See "Code
  editor" below for everything the view does.
- The toolbar above it shows the file state and the actions:
  - a **dirty indicator** ("Edited" with a dot, and a dot on the tab title) while the draft differs
    from the version it is based on;
  - **Save** (⌘S / Ctrl+S while focus is in the editor), disabled while nothing changed;
  - **Find** (⌘F / Ctrl+F while focus is in the editor; the window's Find…, Find Next and Find Previous commands do nothing while focus is in the editor, so the task's find bar does not open as well) opens the find and replace panel described under "Code editor";
  - **Revert** (discard unsaved changes, confirmed) and **Reload** (read the file again; when the
    draft is dirty it asks first);
  - **Pin symbol** pins the innermost Tree-sitter declaration that contains the cursor to the
    composer's prompt context; the composer re-resolves its bounds from the current text before
    every send (`specs/composer-context-pins.md`).
- In a narrow pane, the toolbar wraps its status chips and action group onto additional rows.
  Its height grows with those rows and each action remains reachable without widening the pane
  or clipping the editor. The editor below keeps the remaining scrollable height.
- A Markdown file keeps the **Preview / Source** toggle; Source is the editor and Preview renders
  the current draft.
  The toolbar **Preview** button (on by default, `file-editor-markdown-preview-toggle`) shows the unsaved draft below the
  editor with the transcript's own renderer (`MessageResponse`, `MarkdownDraftPreview.tsx`), so headings, code and lists
  match the conversation; the draft stays the only text owner. Test: `packages/ui/test/markdownDraftPreview.row2373.test.tsx`.
  The rebindable command **Toggle Rendered / Raw Markdown** (`toggleMarkdownView`, default ⌥⌘R / Ctrl+Alt+R,
  Settings → Shortcuts → View) flips the open Markdown file in the preview pane, and the choice is remembered per
  file (up to 200 files, this window's storage; a file never chosen opens rendered). Test:
  `packages/ui/test/markdownViewPrefs.row2497.test.ts`.
- Line endings: a file whose first line break is CRLF is saved with CRLF (the editor works in LF;
  the conversion is `applyLineEnding`). A missing final newline stays missing. The status bar lets
  the user switch the draft's target line ending (`LF` / `CRLF`); changing it from the disk file's
  `baseLineEnding` marks the draft dirty so the next Save writes the chosen line ending through the
  normal hash precondition, and Revert restores `baseLineEnding`.
- **Buffer, load and save race safety.** `useFileEditorDraftStore` stays the single draft owner.
  Switching files (including switching between local and remote workspaces that share a filesystem
  path) invalidates any in-flight read for the previous `draftKey`, clears prior load errors and
  diff state, resets the focus-recheck throttle, and scopes auto-save attempt suppression by
  `draftKey` as well as content/version hash. An in-flight save for a previous `draftKey` still
  updates that previous file's saved state in `useFileEditorDraftStore` on success, but never writes
  status messages, conflict prompts, diff refreshes or `onSaved` callbacks onto the newly active
  file. When the user types additional edits while a save is in flight, completing the save updates
  the view's `baseDocumentField` to the saved base text with the accurate change set from saved text
  to the current buffer rather than rebasing onto unsaved text. Git diff queries in File/Diff mode
  propagate `workspaceIdentity` alongside `workspacePath`, and switching from a binary file to a
  text file checks that any cached viewer slice belongs to the current file path.
- **Compact toolbar and status bar.** The top editor toolbar keeps controls reachable at narrow
  side-pane widths (down to 240 px) without horizontal overflow by wrapping cleanly when needed and
  collapsing secondary buttons into the Actions menu. A compact 24 px (`h-6`) status bar at the
  bottom of the editor surfaces live metadata and quick controls using semantic `text-ui-*`
  typography and container queries so narrow panes never overflow horizontally:
  - live LSP diagnostic counts (errors and warnings with icon + count, clickable to open the
    Problems panel, plus previous/next problem controls when diagnostics are present);
  - clickable cursor and selection readout (`Ln X, Col Y`, plus selected character/line or
    multi-cursor counts) that opens Go to line / column;
  - clickable **Outline** trigger when symbol navigation is available for the file;
  - quick toggles/selectors for **Word wrap**, **Whitespace**, **Indentation** (`Auto`, `Tabs`, `2`,
    `4` or `8` spaces, bound to `useFileEditorSettings`), **Line ending** (`LF` / `CRLF`), **UTF-8**
    encoding and the active language label.
- **File / Diff and conflict comparison.** The editor's **Diff** mode provides **Unified / Split**
  (`diffStyle`), a bordered **Ignore whitespace** toggle chip (`outline` / `selected`), classic
  non-color `+` / `−` gutter indicators (`diffIndicators: "classic"`), whole-word inline diffs
  (`lineDiffType: "word-alt"`) with calibrated full-line and subtle inline emphasis fills plus
  bottom accent underlines and `--diffs-fg-number-override: var(--color-foreground-subtle)` so
  every syntax token and gutter line number clears `>= 4.5:1` WCAG AA across Light, Dim, and Dark,
  line addition/deletion counts alongside hunk count display, and **Refresh**, and when the draft
  has unsaved changes offers comparing the unsaved draft against the disk base (`baseText`) in
  addition to the repository Git diff. In narrow split panes (`< 34rem`), the untrusted-folder
  banner leads with compact plain-language copy (`Trust this folder to run its language server.`,
  keeping the exact server name in `title` and wider panes) alongside `Trust folder` and a
  foreground-contrast dismiss control; in **Diff** mode, it steps back to a quiet neutral hairline
  notice (`subtle`) so the diff toolbar and changed lines keep visual priority. The conflict
  prompt's **Compare** view likewise supports **Unified / Split** with matching directional
  captions.
- When the editor gains focus while the draft is clean, it re-reads the file; if it changed on disk
  the new text is shown with the note "Reloaded: the file changed on disk." A dirty draft is never
  replaced.
- **Conflict prompt.** When a save returns `conflict`, the editor shows "This file changed on disk
  after you opened it." with:
  - **Reload**: discard the draft and load the disk version (confirmed, since it discards typing);
  - **Compare**: shows the disk version against the draft in the diff viewer (unified), inside the
    prompt, without changing either;
  - **Overwrite**: saves the draft with `overwrite: true`;
  - **Cancel**: keeps the draft and the prompt closes; the next save checks again.
  A deleted file shows "This file was deleted on disk." with **Overwrite** (recreate it is not
  offered: the Host only writes existing files, so Overwrite is disabled) and **Cancel**.
- Errors (refused, too large, binary, write failures) are shown in the editor's status row and
  keep the draft. Nothing is retried.

### Auto save and manual save (row 1913)

Settings → Appearance → File editor → **Auto save** (`autoSave`, default on; stored with the other
file editor preferences, so older stored values without it read as on).

- **On.** The draft is written 1 second after the last edit through the same `save` the Save
  button uses (`useEditorAutoSave`, `editorSaveMode.ts`), so the content-hash precondition and the
  Host's containment rules are unchanged. Auto save waits while a conflict prompt is open, while
  agent hunks are under review and while a co-edit session is active, and it never retries the
  same draft text on the same disk version after a failed or conflicting save. **Save** (⌘S) stays
  available; the conflict prompt keeps Reload, Compare, Overwrite and Cancel.
- **Off.** Nothing is written until the user chooses. The toolbar shows **Save** and **Cancel**
  (Cancel discards the unsaved changes after the usual confirmation). When the file changed on disk
  the prompt offers **Override** (save the draft over it, `overwrite: true`) or **Discard** (drop
  the draft and load the version on disk, confirmed), plus **Compare**; it never overwrites
  silently. A deleted file offers Override (disabled, as before) and no Discard.

### Live TeX preview (row 1792)

A standalone `.tex` file opened in the editor shows a PDF beside its source (toolbar **PDF** toggles
the pane; on by default). The Host that owns the workspace compiles the **draft** (not only the saved
file) with a locally installed TeX engine; nothing is downloaded or uploaded.

- **Engines.** `findTexEngine` looks, in this order, for `latexmk`, `pdflatex`, `xelatex`, `lualatex`
  and `tectonic` on `PATH` and in `/Library/TeX/texbin`, `/opt/homebrew/bin`, `/usr/local/bin` and the
  TeX Live `current` folder (a GUI app has a short `PATH`). None found answers `no-engine` with
  "Install MacTeX or BasicTeX … or Tectonic"; the pane shows it and keeps the editor usable.
- **Compile** (`IFileService.compileWorkspaceTex`, `packages/services/src/file/texCompile.ts`; the
  request is the strict `texCompileRequestSchema`). The editor's own admission runs first (real path
  inside the workspace, a regular UTF-8 file, no `.git`, at most 2 MiB; only `.tex`). The draft is
  written to a private temporary folder (`0600`, deleted afterwards) and the engine runs there with
  `-no-shell-escape`, `-interaction=nonstopmode`, `-halt-on-error`, `-file-line-error`, output in that
  folder and the file's own folder on `TEXINPUTS`/`BIBINPUTS`/`BSTINPUTS` (so `\input`, figures and
  `.bib` files resolve), so the project folder is never written. Tectonic runs with `--only-cached`
  (it never downloads support files; the first run on a Mac that has never used it needs one
  ordinary `tectonic` run to fill its cache) and `-Z search-path=<the file's folder>`, with its shell
  escape at its default (off). Classic engines are re-run (at most two
  more passes) while the log asks for it; `latexmk` and `tectonic` rerun themselves. 60 second limit,
  PDF at most 25 MiB, log read at most 4 MiB.
- **Result.** `ok` (PDF as base64 plus warnings), `failed` (diagnostics from the log, `file:line:`
  and `! message / l.N` forms, and the log tail), `no-engine`, `timed-out`, `cancelled`, `refused`.
  A newer compile of the same file (same workspace key, `workspaceIdentity?.trim() || workspaceRoot`)
  stops the older one, which answers `cancelled`; closing the editor cancels the running one.
- **Preview** (`useTexLivePreview`, `texPreviewState.ts`, `TexPdfPane.tsx`). The first compile and
  each edit (800 ms after the last keystroke) request a compile; only the newest answer is used. A
  successful compile replaces the PDF. A failed compile, timeout or missing engine **keeps the last
  good PDF on screen** and never touches the draft: the status says "Compile failed. Showing the last
  good PDF; your edits are kept." with the diagnostics (line, message) above the PDF. The PDF is shown
  with the shared PDF viewer.
- The multi-file paper CLI (`specs/latex-paper-workspace.md`) is unchanged and still needs no TeX
  engine; this preview is a separate, optional use of an engine the user installed.

## Code editor

The editor view is `packages/ui/src/file-editor/CodeEditorView.tsx`; its extensions live in
`packages/ui/src/file-editor/codemirror/`. It is a view of the draft, not a second owner:

- **One owner.** `useFileEditorDraftStore` stays the only owner of the draft text. Every document
  change in the view writes the new text to the store; a store change that did not come from the view
  (load, reload, revert, a filter replacement made through the view) is written into the view. The
  view compares text before writing in either direction, so there is no loop. Loading or reloading a
  file replaces the view's state and clears its undo history; Revert is one undoable change.
- **Base document.** The view keeps the text the draft is based on (the version on disk) and the
  composed changes made since. Line data that describes the file on disk (git changes, blame) is
  placed on the base document and mapped through those changes, so markers move with typing and
  never point at the wrong line; it is re-requested after a save or reload.

### Editing

- Undo history (⌘Z / ⇧⌘Z), multiple cursors and selections: ⌥-click adds a cursor, ⌥-drag makes a
  rectangular (column) selection, ⌃⌥↑ / ⌃⌥↓ add a cursor on the line above or below, ⌘D selects the
  next occurrence of the selection, ⌃⌘E selects all occurrences. Typing, deleting or pasting with
  several cursors is one transaction, so a single Undo reverts the edit at every cursor.
- Bracket matching, auto-closing pairs per language (`closeBrackets` with the language's own
  pairs: backquote in JavaScript/TypeScript, triple quotes are not special, `<` is never
  auto-closed), toggle line comment (⌃/) and block comment (⌥⌘/) with the language's comment tokens, indentation on Enter.
- Folding: a fold gutter (chevrons shown only when the gutter is hovered or a region is folded),
  ⌥⌘[ / ⌥⌘] to fold and unfold at the cursor. Fold regions come from the Tree-sitter fold query of
  the file's language, or from the CodeMirror language's own folding for the fallback languages.
- Soft wrap (Settings → Appearance → File editor → **Wrap long lines**, off by default). With
  **Wrap to indentation** (on by default) a wrapped line continues under the first non-blank
  character of its line instead of the left margin; **Hanging indent** adds 0, 2, 4 or 8 more
  columns to continuation lines. Both are line decorations over CodeMirror's `lineWrapping`.
- Inline color previews: in CSS, SCSS, Less, HTML, JavaScript, TypeScript and JSON files a small
  swatch is drawn before each hex color (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) and each
  `rgb()`/`rgba()`/`hsl()`/`hsla()` color in the visible range. Clicking a swatch of an opaque hex
  color opens the system color picker; choosing a color replaces the literal as one undoable change.
  Swatches are widgets, never part of the text. The picker's hidden `<input type="color">` exists
  only while the picker is open: it is removed when a color is chosen, when the picker is cancelled
  (the input's `cancel` event, or the window regaining focus without a `change`), when another
  swatch opens a picker and when the editor closes. The input and its outside-press listeners
  belong to the swatch's own document, so an editor in a popped-out side pane opens its picker
  in that window (specs/side-pane-popout-v153-row-1390.md).
- SVG preview: editing an `.svg` file shows a live preview of the draft below the text (toolbar
  **Preview** toggles it, on by default), on a checkerboard so transparency is visible. The draft is
  rendered through an `<img>` with a `data:image/svg+xml` URL (allowed by the existing `img-src
  data:`), so scripts, event handlers and external references in the SVG never run or load. A draft
  without an `<svg` element, or over 2 MiB, shows "The draft is not an SVG image that can be
  previewed."

### Syntax highlighting (Tree-sitter in a worker, Lezer fallback)

- Files whose language has a bundled Tree-sitter grammar (JavaScript and JSX, TypeScript, TSX, HTML,
  CSS, JSON, Python) are parsed by `web-tree-sitter` in a same-origin module Web Worker
  (`packages/ui/src/workers/treeSitter.worker.ts`), off the interface thread. Grammar WASMs and
  their `highlights.scm` / `injections.scm` queries come from the grammars' own MIT-licensed npm
  packages (`tree-sitter-javascript`, `tree-sitter-typescript`, `tree-sitter-html`,
  `tree-sitter-css`, `tree-sitter-json`, `tree-sitter-python`), pinned exactly and listed in
  `THIRD-PARTY-NOTICES.md`. Fold queries are Orvlet's own (`codemirror/treeSitterFoldQueries.ts`).
  No Panic code, query, theme or asset is used. The grammar packages also contain native Node
  bindings; the app never loads them and the desktop package excludes them from `app.asar`
  (`packages/desktop/scripts/desktop-native-package-policy.mjs`).
- The active highlighter is visible as `data-syntax-engine` on the editor content
  (`tree-sitter:<language>`, `lezer` or `plain`).
- Injections: HTML `<script>` and `<style>` content is parsed as JavaScript and CSS, and tagged
  JavaScript template literals (`html\`…\``, `css\`…\``) as HTML and CSS, nested up to three levels.
  An injection naming a language without a bundled grammar (JSDoc, regex, Glimmer) is left as the
  host language's text.
- Protocol (renderer ↔ worker, both directions validated at runtime by
  `codemirror/treeSitterProtocol.ts`; an invalid message is dropped and logged without its text):
  - `open { docId, languageId, text, version }`, `edit { docId, version, baseVersion, changes,
    length }`, `highlight { docId, version, from, to }`, `close { docId }`;
  - `ready`, `highlights { docId, version, from, to, spans }` (flat `[from, to, style]` triples),
    `folds { docId, version, ranges }`, `resync { docId }`, `failed { docId?, message }`.
  - The renderer owns the document id and the version counter. Edits are sent as the composed
    changes since the last version the worker acknowledged, debounced; the worker applies them to its
    own copy of the text, edits the old tree (`Tree.edit`) and re-parses incrementally. When the
    resulting length differs from `length`, or `baseVersion` is not the worker's version, the worker
    answers `resync` and the renderer sends a fresh `open`.
  - Stale-result rule: highlights and folds carry the version they were computed for. The renderer
    applies them only when that is still the view's current version; older results are dropped.
    Between a change and its result, existing marks and folds are mapped through the change.
  - Highlights are computed only for the visible range plus a margin and requested again when the
    viewport moves; folds for the whole document, at most 5,000 ranges.
  - Captures of the same range: the upstream queries disagree on precedence, so each grammar
    declares it. The JavaScript, TypeScript and Python queries list general patterns first (the
    later pattern wins); the CSS, JSON and HTML queries list specific patterns first (the first
    wins). Injected layers win over their host. Nested captures render nested, so the innermost
    style shows. TypeScript and TSX use the JavaScript query followed by the TypeScript query (and
    the JSX query for TSX); the JavaScript parameter query is JavaScript-only.
  - Query ranges in `web-tree-sitter` are byte offsets of the UTF-16 text while node positions are
    code units; the engine converts between them.
  - Capture names are mapped once onto `@lezer/highlight` tags (`codemirror/treeSitterTags.ts`),
    resolving a dotted name to its longest listed parent (`function.method.call` →
    `function.method`); the palette styles the tags, so Tree-sitter and Lezer languages look the
    same.
- One worker is shared by every editor view of the window (each view is its own `docId`); it is
  created with the first Tree-sitter view and terminated 30 s after the last one closes. A worker
  that fails to start or load a grammar sends `failed` (with the `docId` of the document concerned,
  or without one for the whole worker), and the affected views fall back to the Lezer mode for that
  language; a worker that crashed is replaced for views opened later. Files without a Tree-sitter grammar use `@codemirror/language-data` (lazy-loaded Lezer
  and legacy stream modes, matched by file name); files it does not know are plain text.
- CSP: WebAssembly compilation is covered by the existing `'wasm-unsafe-eval'`. The worker is a
  bundled same-origin script (`worker-src 'self'`); grammar WASMs are bundled assets fetched from the
  app's own origin. `web-tree-sitter` evaluates JavaScript only for grammars that embed `EM_ASM` /
  `EM_JS` code; none of the bundled grammars does (a test checks their exports), and `eval` stays
  blocked. CodeMirror injects its styles as `<style>` elements, allowed by the existing
  `style-src 'self' 'unsafe-inline'`, so no nonce and no policy change are needed.
- Palette: an original, calm palette built only from Orvlet's `--color-*` tokens (with
  `color-mix()`), so color themes, increased contrast, light and dark apply: quiet gutter numbers,
  a faint current-line tint, the find highlight tokens for search matches. Tree-sitter captures and
  Lezer tags map onto the same classes. Each syntax slot (`--ed-keyword`, `--ed-string`, …) first
  reads the color theme's optional `--color-syntax-*` token (`specs/themes.md`, "Syntax colors")
  and otherwise keeps the mix above.

### Installed TextMate grammars

A grammar the user installed from another editor's declarative files
(`specs/cross-editor-compatibility.md`, "Languages and TextMate grammars") highlights the files its
declared language claims.

- **Choice order.** A bundled Tree-sitter grammar wins (it also drives folds, outline and indent);
  then an installed grammar for the file (exact file name first, then the longest declared
  extension); then the Lezer mode; then plain text. `data-syntax-engine` reads
  `textmate:<scopeName>` while an installed grammar is active. Installing or removing a grammar in
  this window re-runs the choice for open editors.
- **Worker.** Each editor view using an installed grammar starts its own same-origin module worker
  (`packages/ui/src/workers/textMate.worker.ts`), terminated with the view. The worker compiles the
  grammar with Shiki's TextMate engine and its JavaScript regular-expression engine (`shiki/core`,
  `shiki/engine/javascript`, already a dependency; no WebAssembly, no `eval`), in forgiving mode:
  a rule whose regular expression cannot be compiled is skipped, not approximated. Nothing in a
  grammar is fetched, resolved or run; external `include`s of grammars that are not installed match
  nothing.
- **Protocol** (validated at runtime both ways, `codemirror/textMateProtocol.ts`): `load
  { grammar }`, `tokenize { version, text }` → `loaded`, `tokens { version, spans }` (flat
  `[from, to, family]` triples), `failed { message }`. The view owns the version counter, sends
  the whole text debounced after edits, applies only results for its current version and maps
  existing marks through edits meanwhile.
- **Limits.** At most 20,000 lines and 2 MiB are tokenized; a line longer than 5,000 characters
  stays plain (its tokenizer state restarts); each line has a 100 ms tokenizer budget. A worker
  that has not answered 8 s after a request is terminated and the file falls back to the Lezer
  mode or plain text, so a pathological grammar can never freeze the window.
- **Colors.** Each token's scope stack is reduced to one Orvlet syntax family
  (`syntaxFamilyForScopes` in `@orvlet/shared/editor-addons`, TextMate naming conventions,
  innermost known scope wins) and drawn with the same `--ed-*` slots as every other language, so
  color themes apply unchanged. Scopes outside the conventions keep the plain text color.

### Key bindings

CodeMirror's default key map (undo/redo, line moves and copies, ⌘D select next occurrence, ⌘L
select line, ⌘G / ⇧⌘G, ⌥⌘G go to line, fold ⌥⌘[ / ⌥⌘]) plus these editor bindings, chosen to be
familiar to users of native Mac code editors:

| Keys | Command |
|---|---|
| ⌃⌘E | Select all occurrences of the selection |
| ⌃G / ⌥⌘G | Go to line / column (`line`, `line:col`, or `+N`/`-N` relative) |
| ⇧⌥O | Go to symbol (outline jump) |
| ⌃/ | Toggle line comment |
| ⌥⌘/ | Toggle block comment |
| ⌥⌘F | Find and replace (focuses the replace field) |
| ⌘E | Use the selection for find |
| ⇧⌥I | A cursor at the end of every selected line |
| ⌃⌘M | Select inside the enclosing brackets (again: the next pair out) |
| ⌃\ / ⌃\| | Next / previous uncommitted change (git gutter) |
| ⌃⌥↑ / ⌃⌥↓ | Add a cursor on the line above / below |
| ⌥-drag | Rectangular (column) selection |
| ⌃Space | Show completions (language server) |
| F12 | Go to definition |
| ⇧F12 | Find references |
| F2 | Rename symbol |
| ⌘. | Code actions (quick fixes and refactorings) |
| ⇧⌥F | Format document |
| F8 / ⇧F8 | Next / previous problem |
| ⇧⌘M | Problems panel |
| Tab / ⌘→ / Escape | Accept ghost text / accept its next word / dismiss it |

The window handles its own shortcuts at capture time, before the editor sees the key, so these
editor keys are not bound because the app already uses them: ⌘/ (Keyboard Shortcuts; line comment
is ⌃/), ⇧⌘L (Switch Theme; select all occurrences is ⌃⌘E), ⌘[ / ⌘] (Back / Forward; indent is Tab
/ ⇧Tab), ⌥⌘↑ / ⌥⌘↓ (previous / next prompt; add cursors with ⌃⌥↑ / ⌃⌥↓), ⌃M (model menu; jump
to the matching bracket stays on CodeMirror's ⇧⌘\\) and ⌃T (thought level). ⌘F, ⌘G and ⇧⌘G are
also taken by the window, so the editor opens its own find panel from its container's key handler.

### Find and replace

⌘F opens an Orvlet-styled panel at the top of the editor (a CodeMirror `createPanel`, built with
Orvlet's input, button and `:focus-visible` ring styles) with a find field, a collapsible replace row
(collapsed on ⌘F to save vertical space in narrow side panes, expanded with the toggle button or
opened and focused directly by ⌥⌘F), the match count, previous / next (Enter, ⇧Enter, ⌘G / ⇧⌘G)
and toggles for **Match case**, **Regular expression**, **Whole word** and **In selection**. The
panel wraps cleanly in narrow panes with no horizontal overflow, stays synchronized when external
commands such as **Use selection for find** (⌘E) update the query, disables **In selection** when
nothing is selected (and not already scoped), and disables **Replace** / **Replace all** when the
query is empty or invalid. In selection limits matches to the selection ranges that were current
when the toggle was switched on (mapped through later edits). **Replace** replaces the current
match, **Replace all** replaces every match (in the selection when that toggle is on) as one undoable
change. An invalid regular expression shows "Invalid regular expression" and matches nothing.
Escape closes the panel and returns focus to the text.

### Go to line / column and symbol outline

- **Go to line / column** (⌃G, ⌥⌘G, Actions → **Go to line…**, or clicking `Ln X, Col Y` in the
  status bar) opens an Orvlet-styled bottom panel accepting `line`, `line:col`, `:line`, `:line:col`,
  and relative offsets (`+N` / `-N` from the current line). Values outside the document bounds clamp
  cleanly to valid positions or report the valid range `1–N`. Submitting centers the target line and
  returns focus to the editor; Escape closes it without moving the cursor.
- **Go to symbol** (⇧⌥O, Actions → **Go to symbol…**, or the status bar **Outline** button) opens a
  filterable, keyboard-navigable symbol jump list (up to 500 symbols, stale-request guarded):
  1. When an attached language server advertises `documentSymbolProvider`, the editor queries
     `textDocument/documentSymbol` (handling both hierarchical `DocumentSymbol[]` and flat
     `SymbolInformation[]`).
  2. Otherwise, for files with a bundled Tree-sitter grammar, the editor queries the shared
     Tree-sitter worker via its validated `symbols` request/response (`treeSitterProtocol.ts`),
     working even without an LSP server or in an untrusted folder.
  3. For Markdown files (`.md` / `.markdown`), it parses headings (`#`–`######`, ignoring fenced
     code blocks).
  Choosing a symbol jumps to its line and column and focuses the editor.

### Whitespace visibility

Settings → Appearance → File editor → **Show whitespace** (`showWhitespace`, default off; normalized
without resetting older stored settings, and also toggleable directly from the editor Actions menu
and status bar) enables CodeMirror's `highlightWhitespace` and `highlightTrailingWhitespace`
extensions using subtle semantic tokens.

### Git gutters

- **Uncommitted changes** (Settings → Appearance → File editor → **Show uncommitted changes**, on
  by default): a thin bar in the gutter marks lines that differ from the last commit, from the
  existing Host hunk data (`IGitService.getDiffHunks`, unstaged and staged). Added lines, modified
  lines and the position of deleted lines have distinct bars. Staged hunks (index against `HEAD`) are
  mapped to working-tree lines through the unstaged hunks. Requests use the workspace's own git
  service, so a remote workspace asks its remote Host, keyed by `workspaceIdentity?.trim() ||
  workspacePath`. Hunks are requested when the file is loaded, saved or reloaded, never on a timer;
  a failure or a non-repository shows no bars and is not retried.
- **Blame** (Settings → Appearance → File editor → **Show blame**, off by default): a gutter with
  the short commit and author of each line (`IGitService.getBlame`, the same lazy ranges as the
  viewer's blame, `nextBlameRange`), with the full detail as the gutter's tooltip. Uncommitted
  lines show "Not committed". A failure shows "Blame unavailable" once and is not retried.
  - **Heatmap**: each blame label is tinted by how recent the line's last change is, from the
    brand token (`color-mix` of `--color-brand`): strongest within a week (and uncommitted lines),
    then within a month, six months and two years; older lines are untinted (`blameAgeLevel`,
    absolute ages, so a tint never changes as more ranges load; `data-blame-age` 0 to 4).
  - **Author velocity**: the tooltip adds the line author's share of the loaded blame lines, their
    distinct commits among them and commits a week between their first and last commit there, for
    example "Ada: 42 of 120 loaded lines, 5 commits, 0.4 a week since 2026-03-02"
    (`summarizeBlameAuthors`). It covers the lines loaded so far (the visible range and a screen
    either side), which the wording says; uncommitted lines belong to nobody.

### Vim mode

Settings → Appearance → File editor → **Vim mode** (off by default) turns on `@replit/codemirror-vim`
(MIT) for every file editor. It covers normal, insert, visual and command-line modes. Ex commands
are wired to the editor: `:w` saves (the normal Save, with its hash precondition and conflict
prompt), `:q` closes the editor's tab and is refused with "No write since last change (add ! to
override)" while there are unsaved changes, `:q!` discards the draft and closes the tab, `:wq` and
`:x` save and close only when the save succeeded. The current mode (NORMAL, INSERT, VISUAL,
REPLACE) is a badge in the editor toolbar, messages such as the `:q` refusal appear in the
editor's status row, and the ex command line opens at the bottom of the editor. The package's own
status panel is not used, because it fails when Vim mode is switched on in an open editor. With
Vim mode off, none of this is loaded.

### Language intelligence

When a language server handles the file's extension (`specs/lsp.md`, "Editor language servers"),
the editor connects to it through the Local Host with `@codemirror/lsp-client` (MIT, pinned). One
`LSPClient` per (workspace key, server) is shared by the window's editors
(`codemirror/languageServerClients.ts`, reference-counted; the last editor to close releases the
connection). Only local workspaces are served; a remote workspace's editor shows "Language servers
run only for local projects." in its status row once. Servers run project code, so they start
  only in a folder trusted for automation (`specs/lsp.md`, "Folder trust"); in an untrusted or
  undecided folder the toolbar shows the reason and **Trust this folder and start language
  servers**, which records the decision (as the folder trust prompt does) and connects. Settings → Appearance → File editor →
**Language servers** (on by default) turns the whole feature off for every editor.

- **Status.** The toolbar shows the server name ("typescript-language-server") while connected,
  "No language server for .rs files" with **Set up…** (opens Settings → Language servers) when none
  handles the extension but a built-in would, and "The language server stopped." after an exit.
- **Completion** from the server as you type and with ⌃Space, merged with CodeMirror's own
  completion UI; **signature help** while typing arguments (⇧⌘Space shows it again, ⇧⌘↑ / ⇧⌘↓
  switch signatures); **hover** tooltips (Markdown rendered by the client, with HTML sanitized: only
  a fixed set of formatting tags survive, no attributes except `class` on `code`/`pre`, no links'
  `javascript:`/`data:` URLs, no images).
- **Go to definition** (F12): in the same file the cursor moves; in another file of the
  workspace the file opens in the editor at that line and column (`openFile(path, line, column?)`).
  When the server returns multiple definitions, a keyboard-navigable definitions panel opens below
  the text so the user can choose which target to jump to. **Find references** (⇧F12) opens a
  references panel below the text (path, line and the line's text, keyboard-navigable, Escape
  closes it); entries in other files open the same way. Async definition, references, code-action
  and rename callbacks verify the view is still connected before mutating editor state. **Format
  document** (⇧⌥F) applies the server's edits as one undoable change.
- **Trust banner.** In an untrusted folder, `LanguageServerTrustBanner` visibly shows the server's
  trust reason (`status.text`) alongside **Trust folder** (accessible label: "Trust this folder and
  start language servers") and an optional session-local **Dismiss** button; dismissing hides the
  banner for that workspace while keeping a compact status-bar trigger to trust the folder later.
  If a server connection already exited before a subscriber registers `onStopped`, the subscriber
  is notified immediately on a microtask rather than remaining stuck in `"connected"`.
- **Rename symbol** (F2) asks for the new name in an editor dialog, then applies the server's
  `WorkspaceEdit` (`changes` or `documentChanges` text edits): edits to this file are one undoable
  change in the draft; when other files change too, a confirmation lists them ("Rename also changes
  3 other files") and **Apply** writes each through the Host's `writeWorkspaceTextFile` with the
  content hash read just before (a file changed in between, a file with unsaved edits in another
  editor, or a file outside the workspace is skipped and listed). File creation, renaming and
  deletion in a `WorkspaceEdit` are listed and never performed. Nothing is written without Apply.
- **Code actions** (⌘.): quick fixes and refactorings for the cursor or selection
  (`textDocument/codeAction` with the diagnostics under the cursor) in a menu; choosing one applies
  its `edit` the same way as rename, or runs its `command` with `workspace/executeCommand`.
  Refactorings that servers implement as commands (typescript-language-server's extract function
  or constant, inline variable, move to file) answer with a `workspace/applyEdit` request: the Host
  relays that request to the editor **only while a `workspace/executeCommand` the editor sent is
  still unanswered** (at most 8 in flight), and the editor applies it only while it is running the
  code action the user chose, through the same path as rename (this file as one undoable change;
  other files after confirmation with the content-hash check; file operations listed, never
  performed) and answers `applied`. Any other `workspace/applyEdit` is refused (`applied: false`)
  by the Host or by the editor. The Host advertises `workspace.applyEdit` in `initialize`. While
  such a command runs, typescript-language-server's follow-up `_typescript.rename` request (it asks
  the client to start renaming the extracted symbol) is answered `null`, so the command succeeds;
  the user can rename with F2 afterwards.
- **Diagnostics** from `textDocument/publishDiagnostics` become lint markers (underline, gutter
  marker, tooltip) for that file, replaced on every publish. F8 / ⇧F8 go to the next / previous
  problem, ⇧⌘M opens the problems panel. The diagnostic tooltip has **Quick fix…** (the code
  actions for that range) and **Fix with agent**, which sends the file path, line and column,
  severity, source and code, the message and the surrounding lines (at most 20) to the task the
  side pane belongs to as a steer message ("Fix this problem in path:line …"); without an active
  task the button is disabled and says "Open a task in this workspace to ask the agent."

### AI completions (ghost text)

Settings → Appearance → File editor → **AI completions** (off by default). The details, including
the model path, are in `specs/inline-tab-completion.md`. In short: after a pause in typing
(**Completion delay**, 100–2,000 ms, default 350 ms) the editor asks the Local Host for a
completion of the code at the cursor from the user's current model; the suggestion appears as grey
ghost text (one or more lines, indented like the code), **Tab** accepts it, ⌘→ accepts the next
word, Escape or any other edit dismisses it. The toolbar shows which provider and model receive the
code while completions are on.

With **Edit suggestions** also on (`specs/edit-suggestions.md`), the same model may propose an edit of
the lines around the cursor from the user's recent edits in the file: removed lines are struck
through, added lines appear below them, and **Tab** applies the whole edit as one undoable change.

After a save that changed a definition other files use, the editor offers the dependent files'
uses as next-edit locations (`specs/next-edit-suggestions.md`). After saves to two or more files of
a project, the edit flow panel above the status row lists them and suggests the remaining steps,
which **Continue with agent** hands to the side pane's task (`specs/editor-edit-flow.md`).

### Minimap

Settings → Appearance → File editor → **Show minimap** (off by default) draws an overview of the
whole file in a narrow column (80 CSS pixels) at the editor's right edge
(`codemirror/minimap.ts`, an original implementation on a `<canvas>`):

- Each line is a row 2 CSS pixels high (drawn at device-pixel resolution); runs of non-blank
  characters are drawn as blocks at one pixel per column, up to 120 columns, colored by the syntax
  highlight marks on that line (the color of each highlight class is read once from a probe element,
  so themes and contrast settings apply), else with the text color at reduced opacity.
- When the file has more rows than fit, rows are sampled so the whole file fits the column.
- The visible part of the editor is a translucent box; clicking or dragging in the minimap scrolls
  the editor so the pointed line is centred (or drags the box). The minimap is `aria-hidden`; the
  editor's own scrolling stays the accessible path.
- Uncommitted-change bars and diagnostics are drawn as thin marks on its left edge.
- Redraws are coalesced to one per animation frame after document, viewport, highlight or theme
  changes; nothing is drawn while the editor is hidden.

### Not in this editor

Inline prompt edits are a separate spec (`specs/inline-prompt-editing.md`). There is no breakpoint
gutter: the debugger (`specs/debugging.md`) is an agent tool in the agent runtime and has no
editor-side session yet.

## Edit with model

The toolbar's **Edit with model…** and ⌘K / Ctrl+K open an inline edit panel for the selection (or
the current line): an instruction, a model-proposed replacement shown as a diff, Accept or Reject.
See `specs/inline-prompt-editing.md`.

## Filter selection through a command

The editor toolbar offers **Filter selection…** for a nonempty text selection. The dialog shows
its captured input, the project working directory, and an initially empty command field. **Run**
is explicit authorization to execute that exact user-entered command on the Host that owns the
file, with the selected text on standard input. Text is never interpolated into shell code or a
filename. The command runs with `/bin/sh -c` and the Host environment, like a user command in the
integrated terminal; this is not an agent turn and does not consume or change agent approvals.
Help accurately describes that commands have normal user-shell access. Nothing runs on opening
the dialog, from project configuration, or automatically after editing. No command history is saved.

A successful run shows stdout separately from stderr, preserving stdout exactly, including a
trailing newline. **Replace selection** performs one undoable editor change in the unsaved draft.
**Open output** opens a separate text preview tab without modifying the source or writing a file.
An empty successful stdout can delete the selected text after Replace selection. CRLF output is
normalized only when inserting into the LF editor; the output preview retains exact
stdout and the existing Save operation preserves the source file's own line-ending policy.
Replacement is unavailable if the complete resulting file, with that line-ending policy, would
exceed the editor's 2 MiB limit; the successful output can still be opened separately.

Ownership and ordering:

1. The renderer captures the immutable draft object, selected offsets, draft key, path, canonical
   workspace identity and current file-service connection when the dialog opens. It holds only
   that input and the bounded result; `useFileEditorDraftStore` remains the single draft owner.
2. Optional `IFileService.runWorkspaceTextFilter` and `cancelWorkspaceTextFilter` calls reach the
   same workspace Host as file reads/saves. Shared runtime schemas validate each request/result.
   The Host reuses editor file-containment validation (existing regular UTF-8 file, strictly inside
   the canonical project root, excluding `.git`) before admission. The process working directory
   is the canonical project root, not a renderer-selected arbitrary directory.
3. The Host owns each opaque run ID and cancellation key, process group, stdout/stderr buffers and
   deadline. Repeated matching active or retained run IDs share the same admitted result;
   mismatched reuse is refused. Finished results are retained for at most 60 seconds and eight
   records. This is bounded in-memory idempotency, not replay across eviction or Host restart;
   the renderer never automatically retries or resumes a command.
   Cancellation requires the exact run ID, cancellation key and canonical workspace key, so one
   window or same-path remote workspace cannot cancel another request by guessing a file path.
4. Each run is bounded to 30 seconds, 2 MiB of UTF-8 input and stdout, 64 KiB of stderr and a
   16 KiB command. Overflow, invalid UTF-8/NUL output, nonzero exit, launch failure, cancellation
   and timeout never enable replacement. Output is not silently truncated into usable text.
   At most four commands run per Host. Cancel, closing the dialog/editor, connection replacement
   and Host shutdown stop only the owned process tree; a parent-death watchdog covers Host death.
   Finished results have bounded short-lived retention for idempotency, with no disk persistence.
5. Before replacing, the renderer checks that the current draft is the same captured object,
   the editor view still belongs to that file/connection, and the captured range matches. Any edit,
   reload, save, close/reopen or service replacement invalidates replacement, including an ABA edit
   that returns to identical text. The result remains available to copy/open while that dialog
   remains owned. No late completion changes a draft. A replacement the editor cannot apply preserves
   the draft rather than falling back to a non-undoable replacement.
6. Only the existing explicit Save writes the file and performs its hash/conflict checks. Neither
   run nor preview/replacement grants an overwrite, creates a file, starts a provider or changes
   task/session state. An older Host without the optional methods shows an unavailable result.
   No schema/storage migration is required. Commands, selection text and process output are never
   logged or sent to a model by this feature.

Acceptance includes a real source-app selection, typed command, stdin transformation, stdout
preview, replacement, editor Undo and explicit Save; separate output; nonzero exit/invalid output;
cancellation of an owned child; exact trailing-newline behavior; stale draft/connection refusal;
and unchanged source bytes before Save. Unit/Host checks additionally cover limits, containment,
run-ID collision and cancellation isolation. Real remote-machine acceptance is reported separately.

## Verification

- `packages/services/test/workspaceTextFileEdit.test.ts`: read/write round trip, hash precondition
  and conflict with the current content, deleted file, overwrite, containment (outside path,
  symbolic link escaping the root, `.git`), binary and invalid UTF-8 refusal, size limit,
  permission bits preserved, no temporary file left behind.
- `packages/ui/test/fileEditor.test.ts`: line-ending detection and application, dirty state, find
  matching, indentation helpers, draft store keying.
- `packages/ui/test/treeSitterEngine.test.ts`: the real grammar WASMs and upstream queries load in
  `web-tree-sitter`; JavaScript, TypeScript, CSS, JSON and Python highlight spans; HTML with
  `<script>` and `<style>` produces JavaScript and CSS spans through injections; incremental edits
  give the same spans as a fresh parse; a wrong length asks for a resync; fold ranges; no bundled
  grammar exports `EM_ASM`/`EM_JS` code; the protocol validators reject malformed messages.
- `packages/ui/test/codeEditorExtensions.test.ts` (jsdom, real CodeMirror): select next / select
  all occurrences then typing is one undo step; rectangular selection commands; Vim `:w`, `:q`
  (refused while dirty), `:q!`, `:wq` call the editor's save and close handlers; the uncommitted
  and blame gutter data (hunk classification, staged-to-working-tree mapping, markers moving with
  edits, heatmap age levels and tints, the author velocity tooltip); color literal detection; wrap-to-indent decorations; find panel regex / whole word / in
  selection and replace all as one undo step.
- `packages/ui/test/languageServerEditor.test.ts`, `ghostText.test.ts`, `minimap.test.ts`,
  `inlineSplitDiff.test.ts` and `svgDraftPreview.test.ts`: language intelligence against a real
  stdio server through the real Local Host pool, ghost text (including an end-to-end run through
  the Local Host completion service and a fake model on 127.0.0.1), the minimap drawing into a
  recording canvas, the split inline diff, the SVG preview, Escape-then-Tab, the shared Tree-sitter
  worker and the color picker's cleanup.
- `tests/files-pane-tabs.test.ts`: one tab per file and workspace (reopening activates the tab with
  the newest request, a batch opens each file once, the same path under another workspace identity
  is another tab), switching, reordering and closing (the neighbour of a closed active tab becomes
  active, the last close empties the pane). The tree and its file-name search are covered by
  `tests/workspace-file-tree-search.test.ts`; content search across files is `/codesearch`
  (`specs/review-feedback.md`).
- Real app (isolated profile): open a file from the file tree, edit and save with ⌘S; have the
  agent write the same file while the draft is dirty and confirm that the save shows the conflict
  prompt, Compare shows both versions and Overwrite saves.

## Editable scene controls

Supported `.scene.svg` and `.excalidraw` files expose bounded object controls over the existing text draft; ordinary Save retains the same workspace containment and hash precondition. Unsupported scene content shows a readable refusal without altering the draft. See `editable-scenes.md`.

## Bounded JSONL and NDJSON table preview

Files ending .jsonl or .ndjson (case-insensitive) retain the ordinary text editor. An explicit Table preview button below the editor turns on a read-only derived table; it starts off and resets when the draft identity changes. The same draft.text is projected, so typing and reload update the preview without a second draft owner. Parsing performs no file I/O or writes. Save, Undo, find, navigation, remote ownership, containment and the 2 MiB Host read/write refusal stay with their existing owners.

The pure shared public parser accepts at most 1 MiB UTF-8 input, 200 non-empty lines (valid or malformed), 32 encountered columns and 256 UTF-8 bytes per displayed cell/header. Empty lines retain source positions; malformed lines are listed by original line number. Object keys form encounter-order columns; scalar and array rows use Value. Separate row/column/cell truncation warnings are visible. A preview above 1 MiB shows a refusal while text editing remains available. File content renders as text, never HTML or active links.

Contract example: {"a":1} then a blank line, malformed line 3 and {"b":2} on line 4 yields columns a/b, source lines 1 and 4 and malformedLines[3]. Limits are positive safe integers; oversized input is rejected before JSON parsing.

Qualification requires parser and actual component checks plus actual desktop mixed-schema JSONL/NDJSON, capped large content, malformed positions, retained typing/navigation/Undo, unchanged source hash before explicit Save, and reload of changed disk bytes into a fresh draft/preview. Source/component checks alone do not qualify canonical row 1455.

JSONL preview additionally refuses more than 64 nested object/array levels using an iterative parsed-content check; this refusal is distinct from the 1 MiB byte cap and does not disable the text editor. Unexpected projection errors use a general refusal, never an inferred byte-overrun message.

## Inlay hints (row 2689)

The language-server feature set asks for `textDocument/inlayHint` over the visible range (debounced) when the server advertises `inlayHintProvider`, and shows each hint inline. Double-clicking a hint that carries `textEdits` applies them to the document (`packages/ui/src/file-editor/codemirror/lsp/inlayHints.ts`); hints without edits are display-only.

## Indentation setting (row 2684)

Settings → Appearance → File editor → **Indentation** chooses what Tab and automatic indentation insert: Auto (the file's own detected indentation, the default), Tabs, or 2, 4 or 8 spaces. An unknown stored value falls back to Auto and leaves every other file-editor setting unchanged. Together with Auto save, Wrap long lines and Hanging indent this covers the file pane's autosave, indent and word-wrap settings.

## Guarded delete (row 2892e)

`deleteWorkspaceFile({ workspaceRoot, path, expectedSha256 })` deletes one regular workspace file. It resolves the path on real paths inside the workspace root (not
`.git`), refuses symbolic links and non-regular files, serializes with saves of that path, returns `conflict` when the file's SHA-256 differs or the file is gone,
unlinks it and drops its undo history. It returns `deleted`, `conflict` or `refused`. It is not on the read-only lease allowlist. Callers restrict what they ask
to delete (design mode: `design/*.variant-<letter>.html`).
