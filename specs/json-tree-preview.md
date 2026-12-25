# JSON and JSONC tree preview (row 2074)

## Goal

Opening a `.json` or `.jsonc` file in the file preview shows a collapsible tree instead of raw text, with
the source one click away, without changing the file.

## Behavior

- `lib/jsoncTree.ts` reads the file with a tolerant scanner: `//` and `/* */` comments and trailing commas
  are accepted. When either is present the preview says "Not strict JSON: This file has comments. This
  file has trailing commas." (only the ones found). At most 50,000 values are read.
- Every node carries its RFC 6901 JSON pointer (`~` and `/` escaped as `~0` and `~1`) and the 1-based line
  it starts on; `findJsonNode` finds a node by pointer. These are the anchor for node comments.
- `JsonTreePreview.tsx` shows **Tree** (default) and **Source** (the normal code view). The tree opens two
  levels deep; containers show their size (`[3]`, `{2}`), strings are quoted, scalars shown as written.
- An invalid file shows an explicit alert with the line and reason and "Open Source to see and fix it."
- Only plain `file` previews use it; code-review sources keep the code view. Nothing is written and nothing
  leaves the machine.

## Node comments

Each node has a comment button (when the open task keeps comments). The comment is a `json` review comment
(`path`, `pointer`, `line`, `value`) kept with the task; the node shows its count and text, the Comments pane
labels it `path · /pointer`, and sending it adds a note with the file, pointer and value. The tree is read
only; it does not use the JSONL table preview (`specs/jsonl-table-preview.md`). **Open as tab** on a changed
`.json` file in the Review pane opens this preview.

## Verification

`packages/ui/test/jsoncTree.test.ts` (4 tests): pointers and lines, comment and trailing-comma notices,
invalid file error with line, string escapes. The component was type-checked, not rendered in Electron.

Real app: `tests/fixtures/review-comments-real-app.row2046.mjs` (receipt `electron-comments/`): tree, not-strict notice, node comment on `/servers/0/port`, Source and back, an invalid file notice.
