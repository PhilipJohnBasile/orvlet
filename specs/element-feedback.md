# Element feedback on documents, sheets, slides and images

Review comments (`specs/review-feedback.md`) can be anchored to one element of a local file instead
of a quote: a text range of a document, a cell of a sheet, an object of a slide, an element of an
HTML or SVG artifact, a region of an image or a time range (scene) of an audio or video file. The anchor records the element's identity and its content when the comment was made, so the
comment still points at the same element after the file is edited and reopened, and says plainly
when that element changed or is gone. Nothing here calls a model or a tool: comments are stored on
the host; only an explicit, reviewed **Create feedback task** starts work.

## Supported files and elements

| File | Element | Identity kept in the anchor |
| --- | --- | --- |
| `.md`, `.markdown`, `.txt` | text range | quote, up to 64 characters before and after it, start offset, how often the quote occurred |
| `.docx` | text range of the extracted text (`specs/document-reading.md`) | as above |
| `.xlsx` | cell | sheet name, `A1` reference, value, the row's first-column value (row key) and the column's row-1 header (column key), each only when it is unique in the sheet, and a fingerprint of the cell's row and column |
| `.csv`, `.tsv` | cell of the single sheet `Table` (`specs/csv-table-viewer.md`) | as for `.xlsx` |
| `.pptx` | slide object (shape, picture, table, chart, connector) | the slide's `p:sldId` id (stable across reordering), slide position, the object's `p:cNvPr` id and name, its text |
| `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` | rectangular region | SHA-256 of the image bytes, pixel size, region as fractions (0–1) of width and height |
| `.html`, `.htm`, `.svg` | element with an `id` | the `id` (the only identity used), the tag, the element's text |
| `.wav`, `.mp4`, `.m4a`, `.mov` | time range (a scene) | SHA-256 of the media bytes, its duration, start and end in milliseconds |

Every anchor also keeps the file's absolute path and the SHA-256 of the file when the comment was
made (`documentSha256`).

## Model (`packages/shared/src/element-feedback.ts`)

A new review comment anchor kind (runtime-validated with zod, in the same union as the other kinds):

```ts
{ kind: "element", path, documentKind: "text" | "docx" | "xlsx" | "pptx" | "image",
  documentSha256, target }
target =
  | { type: "text", quote, prefix, suffix, start, occurrences? }
  | { type: "cell", sheet, cell, value, rowKey?, columnKey?, rowFingerprint?, columnFingerprint? }
  | { type: "slideObject", slideId, slideIndex, objectId, objectName, objectType, text }
  | { type: "imageRegion", imageSha256, width, height, x, y, w, h }
  | { type: "markupElement", elementId, tag, text }
  | { type: "timeRange", mediaSha256, durationMs, startMs, endMs }
```

`documentKind` also takes `"markup"` (HTML/SVG) and `"media"` (audio/video). HTML/SVG elements are
read by a small lenient tokenizer (`element-feedback-markup.ts`): every element with a valid `id`,
its lower-case tag and its whitespace-collapsed text; `script` and `style` content is not text.
Media duration is read from the WAV `fmt `/`data` chunks or the MP4/MOV `mvhd` box (0 when it
cannot be read; the player's duration is then used for the timeline only).

An **element snapshot** is what the host extracts from the current file: the text, the cells of
every sheet, the objects of every slide, or the image's hash and size.

## Resolving an anchor against the current file

`resolveElementAnchor(anchor, snapshot)` is pure and returns one of:

- **current**: the element is where it was and its content is unchanged.
- **moved**: the same element with the same content was found at a new location (text moved,
  rows inserted above a cell, a slide reordered). The comment shows the new location.
- **stale**: the element is there but its content changed, or the location is ambiguous. The comment
  is flagged "Changed since the comment" with what changed.
- **deleted**: the element is gone (text removed, sheet or slide or object deleted, cell emptied, file
  missing or no longer that kind of file). The comment is flagged "Deleted".

Rules, chosen so a comment is never moved to an unrelated element:

- **Text.** The anchor also stores how often the quote occurred in the whole text when the comment
  was made (`occurrences`). The stored offset still holding the quote with the same context is
  current. Otherwise the quote's occurrences are searched: one occurrence with the same 64 characters
  before and after it is **moved**. A single occurrence whose wider context changed is **moved** only
  when all of these hold: the quote occurred exactly once when the comment was made; the nearest 16
  characters on **both** sides are unchanged, each cut at the nearest line break (so a paragraph
  inserted or removed next to the quote's paragraph still counts); and the quote with that matched
  context is at least 24 characters long. Otherwise it is **stale** ("appears once, but the text
  around it changed; it may be another copy"), with its location offered for a reviewed re-anchor.
  So deleting the block of a short or repeated quote (for example Alice's "TBD" when Bob's block
  also says "TBD") never moves the comment to the other copy. More than one occurrence is **stale**
  ("appears N times"). When the quote no longer occurs but its context still does, the text was
  rewritten: **stale**. Otherwise **deleted**. An anchor without `occurrences` is never moved on the
  near context alone.
- **Cell.** When the comment is made (`buildCellTarget`, `element-feedback-cell.ts`), the row
  label (column A of the cell's row) is stored as `rowKey` only when no other row of the sheet has
  that label, and the column header (row 1 of the cell's column) as `columnKey` only when no other
  column has that header. A label that is not unique is never an anchor. Every new anchor also
  stores `rowFingerprint` and `columnFingerprint`: a 16-hex-digit hash (two 32-bit FNV-1a hashes) of
  the non-empty values of the cell's row, each paired with its column offset from the cell, and of
  its column, each paired with its row offset from the cell, the cell itself excluded. Two rows with
  the same values in different columns therefore have different fingerprints. A dimension with a
  key is located by the key; a dimension without one is kept at its position and checked with its
  fingerprint. The snapshot reads at most 5,000 rows and 100 columns of a sheet; a sheet with any
  non-empty cell past those limits is marked `truncated`, and its cells never get a `rowKey` or
  `columnKey` (a duplicate label past the limit cannot be seen), so they are anchored by position
  and fingerprint.
  Resolution: a missing sheet is **deleted**. A key on a sheet that is now `truncated` is **stale**
  (its uniqueness cannot be checked). A key that is no longer in the sheet is **deleted**; a
  key that now labels more than one row or column is **stale** (also when the original row still
  has it, so a duplicate label added after the comment never moves or keeps it silently). An empty
  cell at the located place is **deleted**. A position-anchored row or column whose fingerprint
  differs is **stale** ("the row at this position changed; its label was not unique, so the comment
  is anchored by position"), with the place offered for a reviewed re-anchor, never moved. Then the
  same value at the same cell is **current**, the same value at a new cell (a row or column with a
  unique key inserted, deleted or reordered) is **moved**, and a different value is **stale**. A value
  that merely appears elsewhere is never used. An anchor stored before fingerprints existed (no
  `rowFingerprint`) cannot show that its keys were unique when it was made, so it is never moved:
  in place with unique keys and the same value it is **current**; a different place found by its
  keys is **stale** with that place offered for a reviewed re-anchor. A reviewed re-anchor of a cell
  rebuilds the target at the offered place with `buildCellTarget` on the current sheet, so its keys
  and fingerprints describe the sheet as it is now and the comment resolves **current** afterwards.
  Limits: a position-anchored column (a duplicate or missing header) turns **stale** when rows are
  inserted, deleted or edited in that column, and a position-anchored row when columns are inserted
  or deleted between its cells, because the fingerprint changes. Rows (or columns) whose values are
  identical in every cell cannot be told apart by content: deleting one leaves the comment
  **current** on the survivor, which holds the same content. On a truncated sheet, cells past the
  limits are not part of a fingerprint.
- **Slide object.** The slide is found by its `p:sldId` id, never by position: a missing slide is
  **deleted** even when another slide now has its position. The object is found by its id within
  that slide only: missing is **deleted**, different text is **stale**, the same text is **current**
  (or **moved** when the slide's position changed).
- **Markup element.** Found by its `id` only, never by position, document order or screen
  coordinates: a missing id is **deleted** (also when another element now sits at the same place),
  an id that now labels more than one element is **stale**, a different tag or text is **stale**,
  otherwise **current** (also when the element moved within the file).
- **Time range.** The same media hash is **current**. Other media whose duration still contains the
  range's start is **stale** ("check the scene at this time"), with the range kept and its end
  clamped to the new duration for a reviewed re-anchor; a start past the new end is **deleted**.
- **Image region.** The same image hash is **current**. A different image (another hash) is
  **stale**: the pixels under the region may be different, so the comment asks for review. A region
  never applies to another file, even with the same coordinates. A missing or unreadable image is
  **deleted**.

## Applying edits (`EditDocumentElements`)

The agent applies the requested change of a feedback item with the built-in **EditDocumentElements**
tool (`apps/orvlet-cli/packages/core/src/tool/handlers/edit-document-elements.ts`, shared logic in
`packages/shared/src/element-edit*.ts`). Input: `file_path`, `expected_sha256` (the hash the
feedback task names as checked when it was created), `edits` (1–50, all of the file's kind) and
optional `sources` (workspace files the new content cites).

| File | Edit | How it is applied |
| --- | --- | --- |
| `.md`, `.txt` | `{ type: "text", quote, start, prefix?, suffix?, occurrences?, new_text }` | the quote at `start` (or located from the anchor context exactly as the comment resolves; anything but current/moved is refused) is replaced |
| `.docx` | same | the quote must lie in one paragraph (no line break, tab or heading/list/table markup); its runs' text is replaced in `word/document.xml`, the first run keeps its formatting |
| `.xlsx` | `{ type: "cell", sheet, cell, value?, row_key?, column_key?, row_fingerprint?, column_fingerprint?, new_value }` | the stored `<c>` is replaced (a number stays a number, text becomes an inline string, the style is kept); formulas and empty cells are refused. With any anchor field (the item's edit target carries them), the cell is resolved like the comment and refused unless it is **current** at the named cell: a key that is no longer unique, a changed fingerprint or a cell that moved is refused |
| `.pptx` | `{ type: "slideObject", slide_id, object_id, text?, new_text }` | the shape (`p:sp`) found by slide id and object id gets one paragraph per line, keeping the first paragraph's and run's properties; pictures, tables and charts are refused |
| `.html`, `.htm`, `.svg` | `{ type: "markupElement", element_id, text?, new_text }` | the content of the element with that id is replaced (escaped); an element that contains other elements is refused |
| `.png` | `{ type: "imageRegion", x, y, w, h, fill }` | the region's pixels are filled with `#rrggbb`/`#rrggbbaa` (8-bit non-interlaced PNGs) |

Guarantees, all checked before anything is written:

- **Concurrent changes.** The file's SHA-256 must equal `expected_sha256`; otherwise nothing is
  written ("The file changed since it was reviewed…"). The optional `value`/`text` fields must
  match the element now. Right before writing the file is read and hashed again, and the write is
  conditional on the revision read (`expectedRevision`, `stale_write`), so a change made while the
  edit was prepared is refused too.
- **Nothing else changes (proof).** After applying, the file's elements are extracted again and
  compared with the original: text outside the edited ranges is identical character for character;
  every other cell of every sheet, every other object of every slide (same order, names, types and
  text) and every other HTML/SVG element (id, tag, text; enclosing elements excepted) is identical;
  every other ZIP part of an Office file is copied byte for byte (only the part holding the element
  is rewritten); every pixel outside an image region is identical. If any check fails, nothing is
  written. The result reports the counts (`proof`) and each change with its content before and
  after.
- **Scoped, not a rewrite.** Only named elements change; overlapping or repeated edits are refused.
- **Sources.** Each cited source must exist inside the workspace; its SHA-256 is recorded in the
  result.
- **Undo and correction.** Text and markup edits return `originalFile`, `content` and a
  `structuredPatch`, so they are a checkpoint of the task (`specs/checkpoints.md`) and the task's
  checkpoint restore undoes them. Office and image edits return the previous content of each
  element; a correction (or an undo) is another reviewed feedback item or edit with that content.
- Permission and approval are those of Write (`edit`, needs approval, path rules on `file_path`);
  Reviewer tasks and research dots are not offered the tool. Like CreateDocument it is offered in
  the Full prompt profile only; a Compact or Minimal session (small context windows) does not get
  it and can address text-file feedback with Edit, without the proof.

Each feedback item names its **Edit target (EditDocumentElements)** — the element at its current
location in the tool's shape — so the agent passes it with the new content; time ranges have no
edit target.

## Host operations (`IReviewCommentService`)

On the host that owns the workspace, next to the comment store:

- `elementSnapshot({ workspacePath, path })` reads the file (absolute; inside `workspacePath` after
  `realpath`; at most 20 MiB; symlinks leaving the workspace refused) and returns its snapshot for the
  feedback pane. Office files use the shared Office reader limits (`office-archive.ts`).
- `resolveElements({ taskId, workspacePath })` resolves every element comment of the task against
  the files as they are now (each file read once) and returns `{ id, state, detail, location? }` per
  comment. Nothing is written.
- `reanchor({ taskId, workspacePath, id })` is the reviewed rebase: it resolves the comment, refuses
  a **deleted** one ("The element was deleted; resolve or delete the comment."), and otherwise
  rewrites its anchor to the element as it is now (new location, new content, new file hash). It is
  a user action only.

A read-only task window may call `list`, `elementSnapshot` and `resolveElements`. An older host
without these methods shows "Element feedback is not available on this host."

## Interface

- **Opening.** `/feedback <path>` (a path inside the task's workspace, absolute or relative) opens an
  **Element feedback** side-pane tab for that file in the open task. Like `/comments`, it is an app
  command: nothing is sent to the model, and a CLI command of the same name wins.
- **Feedback pane.** It shows the file's elements as real controls: the text (select text, then
  **Comment on selection**), each sheet as a grid of cell buttons, each slide with its object
  buttons, the image with a drag-to-draw region (or the X/Y/W/H fields), the HTML/SVG elements with
  an id as buttons with a preview (SVG as an image, HTML in a sandboxed frame where scripts do not
  run), and audio/video in a player with Start/End fields, "Start/End at current time" and a
  timeline that shows one marker per time comment at `start / duration` (width `(end − start) /
  duration`); a marker is a button that moves the player to that time. Choosing an element opens
  the comment field; **Save** stores an `element` comment for the task. **Reload** reads the file
  again.
- **Comment list.** Every element comment of this file is listed with its anchor label (for example
  `Budget!C4`, `Slide 2 · Title 1`, `Region 10%,20% 30×25%`), the state badge (**Current**,
  **Moved**, **Changed since the comment**, **Deleted**) and its detail, with **Edit**, **Resolve**,
  **Delete** and, for moved or changed comments, **Re-anchor to current** (reviewed rebase).
  The task's Review comments pane shows the same labels.
- **Create feedback task.** A button opens a review dialog listing the open element comments of the
  file with checkboxes. Current and moved comments are checked; changed and deleted ones are
  unchecked and cannot be checked (they must be re-anchored, resolved or deleted first). The dialog
  shows the exact message. Only **Create task** in the dialog creates a new task in the workspace
  (`createSession` with that message as its first input); Cancel creates nothing. Before creating,
  the comments are resolved again; if any checked comment is no longer current or moved, nothing is
  created and the dialog shows which one changed. Each item of the message names the file, the file
  hash at the comment and the hash checked when the task was created, the element (with its
  current location), the quote/value/text or region and the comment, and tells the agent to change
  only those elements and to stop if the file's hash differs from the one checked at creation.
- **Sending to the open task.** The Review comments pane's **Send N open comments** includes element
  comments in the same form.

## Keyboard and screen readers

- Every element control is a native button or field with an accessible name (`Budget!C3: 55`,
  `Slide 2 · Title 2`, `#headline <h1>: Quarterly results`, `Comment at Time 0:02.0–0:04.5: …`); the
  region and time range can be typed in labelled fields. Exact text can be typed instead of
  selected; when it occurs more than once an **Occurrence** field chooses which one.
- Choosing an element opens the comment field with focus in it; Escape cancels, ⌘/Ctrl+Return
  saves, and focus returns to the element control that opened it. Editing a comment returns focus
  to its Edit button.
- The comment list is a labelled region ("Element comments (N, M open)"); each comment is a list
  item named by its element and state, and its state badge is a status.
- The review dialog traps focus, Escape closes it and focus returns to **Create feedback task…**;
  its checkboxes are named "Include <element>".

## Failure semantics and privacy

Comment bodies, quotes, cell values, slide and element text are never logged; paths and counts may be. The
host reads only files inside the workspace. Nothing contacts the network. Unsupported files show
"Element feedback supports Markdown, text, Word, Excel, CSV, TSV, PowerPoint, HTML, SVG, image, audio and video files."

Compatibility: a review comment file that contains `element` comments is not readable by an Orvlet
version older than this feature; that version sets the file aside (`.corrupt-<time>`) rather than
overwriting it, so the comments are kept on disk.

## Verification

- `packages/shared/test/element-feedback.test.ts`: every resolution rule (current, moved, stale,
  deleted) per element type, including same coordinates on another image, a reused slide position,
  a value that appears elsewhere, duplicate row labels at the comment, a duplicate label added
  after it, a row reorder with unique labels, and anchors without fingerprints.
- `packages/shared/test/element-edit.test.ts`: each edit kind changes only its element; proofs; a
  changed hash, an unrelated copy, a cell whose key is no longer unique or whose fingerprint
  changed, overlapping edits, formulas, pictures and child elements are refused; every PNG row filter decodes.
- `apps/orvlet-cli/packages/core/test/edit-document-elements.test.ts`: the tool on files written by
  CreateDocument through the real file-system adapter, the write-time refusal of a change made
  while the edit was prepared, the text checkpoint, cited sources.
- `packages/services/test/elementFeedback.test.ts`: snapshots of real `.docx`, `.xlsx`, `.pptx`,
  `.md` and `.png` files written by the test, edits and reopening with a second store instance,
  containment, and `reanchor`.
- `packages/ui/test/elementFeedback.test.ts`: anchor labels, target building from a selection and a
  region, the feedback task message and which comments it may include.
- Real app: `tests/fixtures/element-feedback-real-app.row1490.mjs` (receipt
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1490/`).

## Agent reply (row 2889c)

A comment may hold an optional `agentReply` (`text` up to 2,000 characters, `askedQuestion`, `at`). Only the agent of the chat the comment was
delivered to sets it, through `ReviewCommentResolve` `replies` (service `replyDelivered`; the Host refuses other comments and empty or over-long
text). A reply does not change the comment's status. Sending the comment again clears it. Clients show "Needs you" while the comment is open and
`askedQuestion` is true. Files written before this field existed stay valid.
