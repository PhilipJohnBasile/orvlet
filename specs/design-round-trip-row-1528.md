# Local design document round trip (parity row 1528)

## Behavior

A working HTML/SVG UI file can be exported to a local editable design document, edited as a
design revision, and applied back to the source — entirely on local files, with no design-service
account. `packages/shared/src/design-round-trip.ts` owns the pure transform; callers read and write
the files. It builds on the element-feedback markup reader (`extractMarkupElementRanges`), so the
elements it sees are exactly the elements element comments and edits already anchor to.

- **Export** (`exportDesignDocument`): every element with an `id` becomes one design element with
  that stable id, its tag, its text, its parsed inline `style` properties, and its source offsets
  (`tagStart`, `contentStart`, `contentEnd`). The document records the source path and the
  source's SHA-256. Duplicate ids are refused: an id must resolve to exactly one source location.
- **Revision** (`createDesignRevision`): a list of per-element changes (new text and/or inline
  style property sets/removals) validated against the exported document. Text changes are only
  accepted for elements that hold only text. The revision carries the export's source SHA-256 as
  its base.
- **Apply** (`applyDesignRevision`): refused before anything is produced when the current
  source's SHA-256 differs from the revision's base (a stale revision is never merged blindly).
  Otherwise exactly the named elements' text and `style` attribute change; the result is verified
  by re-exporting it — the same element ids in the same order, changed elements holding the
  revision's values, every other element's style identical and every other text-only element's
  text identical (a container's text is derived from its children, so it follows a named child's
  edit) — or the apply fails and
  returns nothing.

## Product surface: `orvlet design`

The shipped `orvlet` CLI exposes the round trip as a light command (no agent runtime, no network,
local files only; `apps/orvlet-cli/packages/cli/src/design-command.ts`):

- `orvlet design export <source.html|svg> [--out <file.design.json>]` writes the design document
  next to the source by default (`<name>.design.json`). The document's `sourcePath` is stored
  relative to the document's folder. A source with no `id` elements is refused (nothing to map).
- The user edits the document's element `text` and `style` values in any editor; the JSON file is
  the editor contract. Adding, removing, renaming or reordering elements is refused.
- `orvlet design revise <file.design.json> [--out <file.revision.json>]` re-exports the current
  source, refuses when its SHA-256 differs from the document's (the source changed since export),
  computes the per-element changes (`diffDesignDocuments`), validates them as a design revision,
  writes the revision file and prints the review: one line per changed text or style value
  (`reviewDesignRevision`) and the exact source lines the revision would change
  (`previewSourceChange`, computed by applying in memory).
- `orvlet design review <file.revision.json>` prints the same review against the current source and
  writes nothing; a stale base is refused.
- `orvlet design apply <file.revision.json>` applies the revision, re-reads the source right before
  writing and refuses if it changed, then writes it atomically (temporary file and rename).
  Re-exporting afterwards yields the same ids and the revision's values.
- Document and revision files are never overwritten without `--overwrite`. Errors exit 1 with a
  plain message and write nothing. `--json` prints machine-readable results.

No desktop canvas editor is part of this row: the design document file is the editable surface.

## Invariants

- Re-exporting an applied source yields the same element ids and the revision's values: the round
  trip is a fixed point.
- Element identity is the `id` attribute, never position or coordinates. Elements without an id
  are not design elements and are never edited.
- No network, account, or external design service is involved. This is the local file-format
  contract an editor surface can consume; it does not claim Figma compatibility.

## Verification

`apps/orvlet-cli/packages/cli/test/design-command.row1528.test.ts`: the light-command dispatch
reaches `orvlet design`; export → edit the document → revise → review → apply changes exactly the
edited values in the source (diff-asserted), re-export is a fixed point, a source edited after
export is refused at revise and at apply with the source left unchanged, and structural edits of
the document are refused.

`tests/design-round-trip.row1528.test.ts`: export carries stable ids resolvable to source
offsets; a text+style revision changes exactly the mapped source (diff-asserted outside the named
elements); re-export after apply is a fixed point; a stale-base revision is refused; duplicate ids
and text edits on elements with children are refused.
