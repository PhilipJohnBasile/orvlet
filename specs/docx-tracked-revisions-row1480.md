# Tracked-revision DOCX drafting, produced and verified locally (row 1480)

## Goal

Produce a `.docx` that carries reviewed tracked insertions and deletions, comments and a
formatting fix, from a selected source document's paragraphs — entirely on this Mac. No live Word
bridge and no Microsoft Word are required. **Open in Word** (`specs/office-document-bridge.md`)
remains a plain file handoff and is unchanged.

## Behavior

- `buildTrackedRevisionDocx` (`@orvlet/shared/docx-tracked-revisions`) takes validated input:
  an author, an ISO date, and paragraphs of segments. A segment is `keep`, `insert` or `delete`
  text; a `keep` segment may carry one formatting fix (`bold`). A paragraph may carry one comment.
- The writer emits a minimal, deterministic Office Open XML package (stored ZIP entries, fixed
  entry timestamps): `[Content_Types].xml`, package and document relationships,
  `word/document.xml`, `word/comments.xml` (only when a comment exists) and `word/settings.xml`
  with `w:trackRevisions` on.
- Insertions are `w:ins` runs and deletions are `w:del` runs with `w:delText`; both carry the
  author and date from the input. A formatting fix is a run whose `w:rPr` holds the new property
  and a `w:rPrChange` (author, date) holding the previous properties. A comment is a
  `w:commentRangeStart`/`w:commentRangeEnd`/`w:commentReference` in the paragraph plus a
  `w:comment` part entry with the same author and date.
- `acceptAllText` and `rejectAllText` give the two readings of the same input: accept-all keeps
  `keep` + `insert` text, reject-all keeps `keep` + `delete` text. They are the oracle the
  generated file is checked against; the writer never invents text beyond its input.
- Input is strict and bounded (paragraph, segment and text limits; no control characters other
  than tab). Invalid input is refused before any bytes are produced. Nothing is read from disk,
  sent anywhere, or handed to Word by this module.

## Wiring (Office surface)

Desktop Main writes tracked-revision documents through
`writeTrackedRevisionDocxFile`
(`packages/desktop/src/main/docxTrackedRevisionExport.row1480.ts`): validated
input in, the writer's bytes atomically written (0600, temporary file then
rename), and the accept-all/reject-all readings returned with the path.
`OfficeAddinMainV153Row761.exportTrackedRevisionDocx` exposes it on the Office
surface, writing under `office-exports/` in the user-data directory with a
sanitized file name.

## Renderer control (wave 4)

The platform exposes `exportTrackedRevisionDocx(input, fileName)` over its own
IPC channel; Main validates nothing itself beyond the existing writer (the
shared schema refuses invalid input before any bytes are written) and answers
with the written path and the accept-all/reject-all readings, or a problem
string. The renderer control `TrackedRevisionExportButton` takes an explicit
`TrackedRevisionInput` and file name — it never invents revision content — and
appears on a CreateDocument row only when that tool call's input carries a
`trackedRevisions` value that parses against `trackedRevisionInputSchema`.
Clicking it invokes the platform method once and reports the saved path or the
problem. Without the platform method (web/remote) the control is absent.

## Verification

- `tests/docx-tracked-revisions.row1480.test.ts`: builds a document with an insertion, a
  deletion, a formatting fix and a comment; an independent Python reader (standard-library
  `zipfile` + XML, and `python-docx` when installed) confirms `w:ins`/`w:del` author and date,
  the comment text, and that accept-all text equals the intended final text while reject-all
  text equals the source. When LibreOffice (`soffice`) is present, a headless re-save to `.docx`
  must keep the `w:ins`/`w:del` revisions. A missing optional reader is reported as skipped,
  never as passing.
